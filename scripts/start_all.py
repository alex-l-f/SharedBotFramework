"""
Start SharedBotFramework with everything it needs, in one window:

    venv\\Scripts\\python scripts\\start_all.py [--port 5600] [--host 127.0.0.1]

* MIRA's SAFER classifier (:8100)        — when a guard uses a ``safer`` classifier
* NeMo Guardrails (:8300)                — when a guard uses a ``nemo_guardrails`` classifier
* BotBase's embedding service (:8201)    — when the knowledge backend is ``embedding_service``
* the SBF server, with its local embedding model loaded at startup

Each service starts only if the workspace uses it and its files are there
(``--with``/``--without`` override: safer, guardrails, embedding). The
script waits until every service answers, prints where to open the app, and
stops everything on Ctrl+C. Logs go to ``logs/<service>.log``.

A packaged install keeps its services and models next to the app:
``services/safer`` (SAFER's code and checkpoint), ``services/botbase``
(BotBase's embedding service, its index in ``data/botbase``) and ``models``
(the Hugging Face models, used offline).
"""

from __future__ import annotations

import argparse
import os
import socket
import signal
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
LOGS = ROOT / "logs"
VENV_PY = Path(sys.executable)
PACKAGED_SAFER = ROOT / "services" / "safer"
PACKAGED_BOTBASE = ROOT / "services" / "botbase"
MODELS = ROOT / "models"


def answers(url: str) -> bool:
    try:
        with urllib.request.urlopen(url, timeout=2) as res:
            return res.status < 500
    except Exception:
        return False


def needed() -> dict[str, str]:
    """What the workspace uses: service → reason."""
    from sbf.settings import get_settings
    from sbf.workspace import workspace
    out = {}
    # Classifiers some system's enabled guards use (a defined but unattached one needs no service).
    used = {g.classifier for s in workspace.systems.list() for g in s.guards if g.enabled}
    providers = {c.provider for c in workspace.classifiers.list() if c.id in used}
    if "safer" in providers:
        out["safer"] = "a guard uses a SAFER classifier"
    if "nemo_guardrails" in providers:
        out["guardrails"] = "a guard uses a NeMo Guardrails classifier"
    if get_settings().knowledge.backend == "embedding_service":
        out["embedding"] = "the knowledge backend is BotBase's embedding service"
    return out


class Service:
    def __init__(self, name: str, cmd: list[str], health: str, env: dict | None = None, cwd: Path = ROOT,
                 timeout: float = 300):
        self.name, self.cmd, self.health, self.env, self.cwd, self.timeout = name, cmd, health, env, cwd, timeout
        self.proc: subprocess.Popen | None = None

    def start(self) -> None:
        if answers(self.health):
            print(f"  {self.name:<11} already running ({self.health})")
            return
        LOGS.mkdir(exist_ok=True)
        log = open(LOGS / f"{self.name}.log", "w", encoding="utf-8")
        group = ({"creationflags": subprocess.CREATE_NEW_PROCESS_GROUP} if os.name == "nt"
                 else {"start_new_session": True})  # its own group, so stop() reaches its children
        self.proc = subprocess.Popen(self.cmd, cwd=self.cwd, env={**os.environ, **(self.env or {})},
                                     stdout=log, stderr=subprocess.STDOUT, **group)
        print(f"  {self.name:<11} starting (log: logs/{self.name}.log)")

    def wait(self) -> bool:
        deadline = time.time() + self.timeout
        while time.time() < deadline:
            if answers(self.health):
                print(f"  {self.name:<11} ready")
                return True
            if self.proc is not None and self.proc.poll() is not None:
                print(f"  {self.name:<11} FAILED (exit {self.proc.returncode}) — see logs/{self.name}.log")
                return False
            time.sleep(1)
        print(f"  {self.name:<11} not answering after {int(self.timeout)} s — see logs/{self.name}.log")
        return False

    def stop(self) -> None:
        if self.proc is None or self.proc.poll() is not None:
            return
        if os.name == "nt":  # the whole process tree (uvicorn workers, the guardrails venv's python)
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(self.proc.pid)], capture_output=True)
        else:
            try:
                os.killpg(self.proc.pid, signal.SIGTERM)
                self.proc.wait(timeout=15)
            except subprocess.TimeoutExpired:
                os.killpg(self.proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass


def lan_address() -> str:
    """This machine's address as other machines reach it (best guess)."""
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
            s.connect(("10.255.255.255", 1))  # no packet is sent
            return s.getsockname()[0]
    except OSError:
        return "<this machine's address>"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=5600)
    parser.add_argument("--mira", help="MIRA's ChattyMIRA folder, or a folder with safer_service.py and its checkpoint",
                        default=str(PACKAGED_SAFER) if PACKAGED_SAFER.is_dir() else r"E:\MIRA_Staging\ChattyMIRA")
    parser.add_argument("--botbase", help="BotBase folder (embedding service)",
                        default=str(PACKAGED_BOTBASE if PACKAGED_BOTBASE.is_dir() else ROOT.parent / "BotBase"))
    parser.add_argument("--with", dest="with_", action="append", default=[], choices=["safer", "guardrails", "embedding"])
    parser.add_argument("--without", action="append", default=[], choices=["safer", "guardrails", "embedding"])
    args = parser.parse_args()

    wanted = needed()
    for name in args.with_:
        wanted.setdefault(name, "asked for")
    for name in args.without:
        wanted.pop(name, None)

    if MODELS.is_dir():  # packaged models: no downloads (embeddinggemma is gated on Hugging Face)
        os.environ.setdefault("HF_HUB_CACHE", str(MODELS))
        os.environ.setdefault("HF_HUB_OFFLINE", "1")
    services: list[Service] = []
    print("SharedBotFramework")
    if "safer" in wanted:
        checkpoint = [*(Path(args.mira) / "dist").glob("checkpoint_*.pt"), *Path(args.mira).glob("checkpoint_*.pt")]
        if checkpoint:
            services.append(Service("safer", [str(VENV_PY), "scripts/run_safer.py", "--mira", args.mira],
                                    "http://127.0.0.1:8100/health", timeout=600))
        else:
            print(f"  safer       skipped: no SAFER checkpoint in {args.mira} ({wanted['safer']})")
    if "guardrails" in wanted:
        services.append(Service("guardrails", [str(VENV_PY), "scripts/run_guardrails.py"],
                                "http://127.0.0.1:8300/v1/rails/configs", timeout=900))
    if "embedding" in wanted:
        packaged = Path(args.botbase) == PACKAGED_BOTBASE  # this app's environment; its index in the data folder
        bb_py = VENV_PY if packaged else Path(args.botbase) / "venv" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
        if bb_py.exists():
            cmd = [str(bb_py), "scripts/run_botbase_embedding.py", "--botbase", args.botbase]
            if packaged:
                from sbf.settings import DATA_DIR
                cmd += ["--index-dir", str(DATA_DIR / "botbase")]
            services.append(Service("embedding", cmd, "http://127.0.0.1:8201/health", timeout=600))
        else:
            print(f"  embedding   skipped: no BotBase environment at {bb_py} ({wanted['embedding']})")
    server = Service("sbf", [str(VENV_PY), "run.py", "--host", args.host, "--port", str(args.port)],
                     f"http://127.0.0.1:{args.port}/api/auth/status", env={"SBF_PREWARM": "1"})

    try:
        for s in services:
            s.start()
        ok = all([s.wait() for s in services])
        server.start()
        if not server.wait():
            print("\nThe app did not start — see logs/sbf.log")
            return 1
        print()
        print(f"Open http://{'127.0.0.1' if args.host in ('0.0.0.0', '::') else args.host}:{args.port}"
              + ("" if ok else "   (some services failed; the app runs without them)"))
        if args.host in ("0.0.0.0", "::"):
            print(f"  from other machines: http://{lan_address()}:{args.port}")
        print("Ctrl+C stops everything.")
        while True:
            time.sleep(2)
            for s in [*services, server]:
                if s.proc is not None and s.proc.poll() is not None:
                    print(f"  {s.name} stopped (exit {s.proc.returncode}) — see logs/{s.name}.log")
                    s.proc = None
                    if s is server:
                        return 1
    except KeyboardInterrupt:
        print("\nStopping…")
        return 0
    finally:
        for s in [server, *reversed(services)]:
            s.stop()


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt))
    raise SystemExit(main())
