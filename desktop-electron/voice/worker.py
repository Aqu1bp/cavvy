"""Local English dictation. Binary input is length-prefixed mono 16 kHz PCM16."""
import json
import os
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from guard import protect

ASR = 'tpmaerk/parakeet-ultra-sherpa-onnx-int8'
REVISION = 'b86784a3a5356cbd126f710b61cd90c5fe5898f1'
ADAPTER = ROOT / 'adapter'
CONFIG = json.loads((ADAPTER / 'adapter_config.json').read_text())
FILES = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']


def weights(install):
    from huggingface_hub import snapshot_download
    def fetch(repo, revision, files):
        return Path(snapshot_download(repo, revision=revision, allow_patterns=files,
                                      local_files_only=not install, token=False))
    return (fetch(ASR, REVISION, FILES),
            fetch(CONFIG['base_model_name_or_path'], CONFIG['revision'],
                  ['*.json', '*.safetensors', '*.txt', '*.jinja']))


def recognizer(path):
    import sherpa_onnx
    encoder, decoder, joiner, tokens = [str(path / f) for f in FILES]
    return sherpa_onnx.OfflineRecognizer.from_transducer(
        encoder=encoder, decoder=decoder, joiner=joiner, tokens=tokens,
        model_type='nemo_transducer', feature_dim=128, num_threads=4)


def editor(path):
    import torch
    from transformers import AutoModelForCausalLM, AutoTokenizer
    from peft import PeftModel
    device = 'mps' if torch.backends.mps.is_available() else 'cuda' if torch.cuda.is_available() else 'cpu'
    torch.set_num_threads(4)
    tokenizer = AutoTokenizer.from_pretrained(path, extra_special_tokens={}, local_files_only=True)
    # On a Mac's GPU the default attention writes ". . . ." in float16, so every edit was dropped (torch 2.8).
    base = AutoModelForCausalLM.from_pretrained(path, dtype=torch.float32 if device == 'cpu' else torch.float16,
                                               attn_implementation='eager' if device == 'mps' else None,
                                               local_files_only=True, use_safetensors=True)
    model = PeftModel.from_pretrained(base, str(ADAPTER), local_files_only=True).to(device).eval()

    @torch.inference_mode()
    def clean(text):
        prompt = f'app: Cavvy\ntone: formal\ntext: {text}\nout:'
        inputs = tokenizer(prompt, return_tensors='pt').to(device)
        size = inputs.input_ids.shape[1]
        if size > 512:
            return text
        ids = model.generate(**inputs, max_new_tokens=size + 32, do_sample=False,
                             pad_token_id=tokenizer.eos_token_id)
        if ids[0, -1].item() != tokenizer.eos_token_id:
            return text
        result = tokenizer.decode(ids[0, size:], skip_special_tokens=True).strip()
        return protect(text, result)[0]
    return clean


def serve():
    import numpy as np
    asr_path, model_path = weights(False)
    asr = recognizer(asr_path)
    try:
        clean = editor(model_path)
    except Exception:
        clean = None
    while header := sys.stdin.buffer.read(4):
        size = int.from_bytes(header, 'little')
        if not 0 < size <= 32000 * 120 or size % 2:
            return
        pcm = sys.stdin.buffer.read(size)
        if len(pcm) != size:
            return
        stream = asr.create_stream()
        stream.accept_waveform(16000, np.frombuffer(pcm, dtype='<i2').astype(np.float32) / 32768)
        asr.decode_stream(stream)
        raw = stream.result.text.strip()
        text = raw
        if raw and clean:
            try:
                text = clean(raw)
            except Exception:
                pass
        print(json.dumps(dict(raw=raw, text=text)), flush=True)


if __name__ == '__main__':
    install = sys.argv[1:] == ['--install']
    if install:
        weights(True)
    else:
        os.environ['HF_HUB_OFFLINE'] = '1'
        serve()
