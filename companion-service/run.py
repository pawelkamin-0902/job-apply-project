import uvicorn

from app.config import PORT

if __name__ == "__main__":
    # Fail loud at boot if the cover-letter save route is missing — a stale process
    # without /save-cover-letter is what leaves gpt-auto letters with no Word/PDF.
    from app.main import app as _app

    paths = {getattr(r, "path", None) for r in _app.routes}
    for required in ("/save-cover-letter", "/cover-letter-prompt-preview", "/gpt-run-log"):
        if required not in paths:
            raise SystemExit(f"Companion is missing {required} — check app/main.py before starting.")
    print(f"Companion routes OK (incl. /save-cover-letter) on 127.0.0.1:{PORT}")
    uvicorn.run("app.main:app", host="127.0.0.1", port=PORT, reload=False)
