import sys
import json
import os
import wave
import numpy as np
import sherpa_onnx


def read_wav_mono_float32(wav_path: str):
    with wave.open(wav_path, "rb") as wf:
        sr = wf.getframerate()
        nch = wf.getnchannels()
        sw = wf.getsampwidth()
        frames = wf.readframes(wf.getnframes())
    if sw == 2:
        data = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    elif sw == 4:
        data = np.frombuffer(frames, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:
        raise ValueError(f"Unsupported sample width: {sw}")
    if nch > 1:
        data = data.reshape(-1, nch).mean(axis=1)
    return data, sr


def main():
    if len(sys.argv) < 3:
        sys.stderr.write("Usage: local_asr.py <model_dir> <wav_path> [language] [num_threads]\n")
        sys.exit(2)

    model_dir = sys.argv[1]
    wav_path = sys.argv[2]
    language = sys.argv[3] if len(sys.argv) > 3 and sys.argv[3] else "auto"
    num_threads = int(sys.argv[4]) if len(sys.argv) > 4 else max(2, min(8, (os.cpu_count() or 4) // 2))

    int8_model = os.path.join(model_dir, "model.int8.onnx")
    fp32_model = os.path.join(model_dir, "model.onnx")
    model_path = int8_model if os.path.exists(int8_model) else fp32_model
    tokens_path = os.path.join(model_dir, "tokens.txt")

    if not os.path.exists(model_path) or not os.path.exists(tokens_path):
        sys.stderr.write(f"Model files not found in {model_dir}\n")
        sys.exit(3)

    recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
        model=model_path,
        tokens=tokens_path,
        language=language,
        use_itn=True,
        num_threads=num_threads,
        provider="cpu",
    )

    samples, sr = read_wav_mono_float32(wav_path)
    stream = recognizer.create_stream()
    stream.accept_waveform(sr, samples)
    recognizer.decode_stream(stream)
    text = (stream.result.text or "").strip()
    sys.stdout.write(json.dumps({"text": text}, ensure_ascii=False))


if __name__ == "__main__":
    main()
