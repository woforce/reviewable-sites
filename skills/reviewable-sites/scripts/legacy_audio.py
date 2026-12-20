"""Decode one older attachment in memory. stdin: base64 lines then END; NEXT for each WAV part."""
import base64
import io
from pathlib import Path
import shutil
import subprocess
import sys
import wave


def main():
    # Only use the installed binary or the existing, known local FFmpeg distribution.
    ffmpeg = shutil.which("ffmpeg") or Path.home() / ".local/opt/uxplay-1.73.7/bin/ffmpeg"
    if not Path(ffmpeg).is_file():
        raise SystemExit("FFmpeg unavailable")
    print("READY", flush=True)
    data = base64.b64decode("".join(iter(input, "END")), validate=True)
    pcm = subprocess.run([
        ffmpeg, "-nostdin", "-v", "error", "-protocol_whitelist", "pipe",
        "-i", "pipe:0", "-map", "0:a:0", "-t", "602", "-ac", "1", "-ar", "12000",
        "-f", "s16le", "pipe:1"
    ], input=data, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True).stdout
    if not pcm or len(pcm) > 601 * 24000:
        raise SystemExit("Invalid audio duration")
    size = 25 * 24000
    print((len(pcm) + size - 1) // size, flush=True)
    for offset in range(0, len(pcm), size):
        if input() != "NEXT":
            return
        buf = io.BytesIO()
        with wave.open(buf, "wb") as part:
            part.setparams((1, 2, 12000, 0, "NONE", "NONE"))
            part.writeframes(pcm[offset:offset + size])
        print(base64.b64encode(buf.getvalue()).decode(), flush=True)


if __name__ == "__main__":
    main()
