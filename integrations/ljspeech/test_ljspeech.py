import io
import wave
from pathlib import Path

import pytest

import ljspeech

METADATA = (
    'LJ002-0176|"an unbalanced quote, and 3 more|"an unbalanced quote, and three more\n'
    "LJ002-0175|raison d'être in 1813|raison d'être in eighteen thirteen\n"
)
BASE = "https://mirror.example/"


def wav_bytes(frames: int) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(22050)
        w.writeframes(b"\0\0" * frames)
    return buf.getvalue()


@pytest.fixture
def data_dir(tmp_path: Path) -> Path:
    (tmp_path / "metadata.csv").write_text(METADATA, encoding="utf-8")
    (tmp_path / "wavs").mkdir()
    return tmp_path


def test_loads_clips_by_id_leaving_quotes_alone(data_dir: Path):
    first, second = ljspeech.load_clips(data_dir)
    assert first == ljspeech.Clip("LJ002-0175", "raison d'être in 1813", "raison d'être in eighteen thirteen")
    assert second.transcription == '"an unbalanced quote, and 3 more'


def test_reads_the_header_from_only_the_start_of_the_file():
    data = wav_bytes(22050 * 2)
    info = ljspeech.parse_wav_header(data[: ljspeech.HEADER_BYTES], len(data))
    assert info == ljspeech.WavInfo(frames=44100, sample_rate=22050, channels=1, bits_per_sample=16,
                                    size_bytes=len(data))
    assert info.duration_seconds == 2.0


def test_rejects_bad_audio():
    data = wav_bytes(22050)
    with pytest.raises(ValueError, match="truncated"):
        ljspeech.parse_wav_header(data[: ljspeech.HEADER_BYTES], len(data) - 1000)
    with pytest.raises(ValueError, match="not a readable WAV"):
        ljspeech.parse_wav_header(b"<html>", 6)
    with pytest.raises(ValueError, match="no audio"):
        ljspeech.parse_wav_header(wav_bytes(0), 44)


def test_uses_the_local_header_only_if_the_sizes_match(data_dir: Path, monkeypatch):
    local, remote = wav_bytes(100), wav_bytes(200)
    path = data_dir / "wavs" / "LJ002-0175.wav"
    path.write_bytes(local)
    fetched = []

    class Response:
        content = remote

        def raise_for_status(self):
            pass

    monkeypatch.setattr(ljspeech.requests, "get", lambda url, **_: fetched.append(url) or Response())
    assert ljspeech.read_wav_info(path, "u", len(local)).frames == 100
    assert fetched == []
    assert ljspeech.read_wav_info(path, "u", len(remote)).frames == 200
    assert fetched == ["u"]


def test_maps_a_clip_to_a_sound_and_annotations(data_dir: Path):
    clip = ljspeech.load_clips(data_dir)[0]
    data = wav_bytes(22050)
    sound = ljspeech.sound_for(clip, ljspeech.parse_wav_header(data, len(data)), BASE)
    assert sound["audio_url"] == "https://mirror.example/LJ002-0175.wav"
    assert sound["duration_seconds"] == 1.0
    assert sound["title"] == "LJ002-0175: raison d'être in 1813"
    assert sound["formats"] == [{
        "url": "https://mirror.example/LJ002-0175.wav",
        "mime_type": "audio/wav",
        "metadata": {"sample_rate": 22050, "channels": 1, "bit_depth": 16, "sample_format": "int",
                     "size_bytes": len(data)},
    }]
    assert ljspeech.annotations_for(clip) == [
        {"schema": "ljspeech-transcription@1", "text": "raison d'être in 1813"},
        {"schema": "ljspeech-metadata@1", "kv": {
            "ljspeech_id": "LJ002-0175", "normalized_transcription": "raison d'être in eighteen thirteen"}},
        {"schema": "tags@1", "tags": ["speech"]},
    ]


def test_ingests_only_mirrored_clips(data_dir: Path, monkeypatch, capsys):
    data = wav_bytes(22050)
    (data_dir / "wavs" / "LJ002-0175.wav").write_bytes(data)
    (data_dir / "wavs" / "LJ002-0176.wav").write_bytes(data)
    monkeypatch.setattr(ljspeech, "list_bucket", lambda _: {"LJ002-0175.wav": len(data)})
    assert ljspeech.main(["--data-dir", str(data_dir), "--dry-run"]) == 0
    out, err = capsys.readouterr()
    assert "LJ002-0175" in out and "LJ002-0176" not in out
    assert "2 clips in metadata.csv; 1 mirrored" in err
