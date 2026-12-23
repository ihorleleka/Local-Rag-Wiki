from __future__ import annotations

import copy
import os
from typing import Any

from chromadb.utils import embedding_functions
from tokenizers import Tokenizer

# Texts Chroma's embedding function gives the model at once.
_MODEL_BATCH = 32


class _PaddingTokenizer:
    """Pads to one length without changing the tokenizer other threads use."""

    def __init__(self, tokenizer: Any, length: int) -> None:
        self._tokenizer = tokenizer
        self._length = length

    def encode(self, text: str) -> Any:
        encoding = self._tokenizer.encode(text)
        encoding.pad(self._length, pad_id=0, pad_token="[PAD]")
        return encoding


class OnnxMiniLmProvider:
    """`all-MiniLM-L6-v2` embeddings via ONNX Runtime.

    ChromaDB already ships ONNX Runtime and the quantized MiniLM weights, so this
    provider reuses them instead of pulling the PyTorch/transformers stack. A
    second, untruncated tokenizer instance backs token counting and windowing;
    the embedding function itself pads/truncates to the model window internally.
    """

    def __init__(self, model_name: str | None = None) -> None:
        # ONNX MiniLM is the only bundled local model; Settings warns about others.
        del model_name
        self._embedding_function = embedding_functions.ONNXMiniLM_L6_V2()
        self._embedding_function._download_model_if_not_exists()
        tokenizer_path = os.path.join(
            self._embedding_function.DOWNLOAD_PATH,
            self._embedding_function.EXTRACTED_FOLDER_NAME,
            "tokenizer.json",
        )
        self._tokenizer = Tokenizer.from_file(tokenizer_path)
        self._tokenizer.no_truncation()
        self._tokenizer.no_padding()
        self._max_tokens = int(self._embedding_function.max_tokens())
        # It keeps truncating to the model window; ``embed`` does the padding.
        self._embedding_function.tokenizer.no_padding()

    def embed(self, texts: list[str]) -> list[list[float]]:
        if not texts:
            return []
        # Chroma pads every text to the model window. The attention mask keeps padding
        # out of the vector, so group texts of similar length and pad to the longest.
        lengths = [min(self.token_count(text), self._max_tokens) for text in texts]
        order = sorted(range(len(texts)), key=lengths.__getitem__)
        vectors: list[list[float]] = [[] for _ in texts]
        self._embedding_function.model  # loaded once here, shared by the copies below
        for start in range(0, len(order), _MODEL_BATCH):
            group = order[start : start + _MODEL_BATCH]
            function = copy.copy(self._embedding_function)
            function.tokenizer = _PaddingTokenizer(self._embedding_function.tokenizer, lengths[group[-1]])
            embedded = function([texts[index] for index in group])
            for index, vector in zip(group, embedded):
                vectors[index] = [float(value) for value in vector]
        return vectors

    @property
    def max_input_tokens(self) -> int:
        return self._max_tokens

    def token_count(self, text: str) -> int:
        return len(self._tokenizer.encode(text, add_special_tokens=True).ids)

    def is_ordinary_word(self, word: str) -> bool:
        """True for lower-case words the model knows whole.

        Its vocabulary holds the frequent words of English. Product names, rare
        terms and most words of other languages are split into pieces.
        """
        return self._tokenizer.token_to_id(word) is not None

    def truncate_to_tokens(self, text: str, max_tokens: int) -> str:
        if max_tokens <= 0:
            return ""
        token_ids = self._tokenizer.encode(text, add_special_tokens=False).ids[:max_tokens]
        return self._tokenizer.decode(token_ids, skip_special_tokens=True).strip()

    def split_to_token_windows(self, text: str, max_tokens: int) -> list[str]:
        if max_tokens <= 0:
            return []
        token_ids = self._tokenizer.encode(text, add_special_tokens=False).ids
        return [
            self._tokenizer.decode(token_ids[start : start + max_tokens], skip_special_tokens=True).strip()
            for start in range(0, len(token_ids), max_tokens)
            if token_ids[start : start + max_tokens]
        ]

