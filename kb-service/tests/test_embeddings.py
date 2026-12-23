from __future__ import annotations

import importlib
import sys
import types
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "src"
if str(SRC) not in sys.path:
    sys.path.insert(0, str(SRC))


class DummyEmbeddingFunction:
    DOWNLOAD_PATH = "/tmp/onnx-model"
    EXTRACTED_FOLDER_NAME = "onnx"

    def __init__(self) -> None:
        self.downloaded = False
        self.batches = []
        self.model = object()
        self.tokenizer = DummyTokenizer()
        self.tokenizer.padding = self.tokenizer.window = 256
        self.during_call = []

    def _download_model_if_not_exists(self) -> None:
        self.downloaded = True

    def max_tokens(self) -> int:
        return 256

    def __call__(self, texts):
        # Chroma encodes text by text and stacks the results, as this does.
        lengths = [len(self.tokenizer.encode(text).ids) for text in texts[:1]]
        while self.during_call:
            self.during_call.pop()()
        lengths += [len(self.tokenizer.encode(text).ids) for text in texts[1:]]
        if len(set(lengths)) > 1:
            raise ValueError("setting an array element with a sequence")
        self.batches.append((list(texts), lengths[0]))
        return [[float(len(text)), 0.2, 0.3] for text in texts]


class DummyEncoding:
    def __init__(self, ids) -> None:
        self.ids = ids

    def pad(self, length, *, pad_id=0, pad_token="[PAD]") -> None:
        self.ids += [pad_id] * (length - len(self.ids))


class DummyTokenizer:
    last_instance: "DummyTokenizer | None" = None

    def __init__(self) -> None:
        self.truncation_disabled = False
        self.padding = 0
        self.window = None
        self.vocabulary = {"setup": 7, "connection": 0}
        self.padding_disabled = False
        DummyTokenizer.last_instance = self

    @classmethod
    def from_file(cls, path):
        instance = cls()
        instance.path = path
        return instance

    def no_truncation(self) -> None:
        self.truncation_disabled = True

    def no_padding(self) -> None:
        self.padding_disabled = True
        self.padding = 0

    def enable_padding(self, *, pad_id=0, pad_token="[PAD]", length=0) -> None:
        self.padding = length

    def encode(self, text, add_special_tokens=True):
        ids = list(range(len(text.split())))
        if add_special_tokens:
            ids = [101, *[i + 1 for i in ids], 102]
        encoding = DummyEncoding(ids[: self.window])
        encoding.pad(self.padding)
        return encoding

    def token_to_id(self, token):
        return self.vocabulary.get(token)

    def decode(self, token_ids, skip_special_tokens=True):
        return " ".join(f"tok{token_id}" for token_id in token_ids)


def install_fakes():
    chromadb_module = types.ModuleType("chromadb")
    utils_module = types.ModuleType("chromadb.utils")
    ef_module = types.ModuleType("chromadb.utils.embedding_functions")
    ef_module.ONNXMiniLM_L6_V2 = DummyEmbeddingFunction
    utils_module.embedding_functions = ef_module
    chromadb_module.utils = utils_module
    sys.modules["chromadb"] = chromadb_module
    sys.modules["chromadb.utils"] = utils_module
    sys.modules["chromadb.utils.embedding_functions"] = ef_module

    tokenizers_module = types.ModuleType("tokenizers")
    tokenizers_module.Tokenizer = DummyTokenizer
    sys.modules["tokenizers"] = tokenizers_module


class EmbeddingProviderTests(unittest.TestCase):
    def setUp(self) -> None:
        install_fakes()
        sys.modules.pop("kb_service.embeddings", None)
        self.embeddings = importlib.import_module("kb_service.embeddings")

    def test_provider_uses_onnx_embedding_and_untruncated_tokenizer(self) -> None:
        provider = self.embeddings.OnnxMiniLmProvider("all-MiniLM-L6-v2")

        self.assertEqual(provider.max_input_tokens, 256)
        self.assertEqual(provider.embed(["a", "b"]), [[1.0, 0.2, 0.3], [1.0, 0.2, 0.3]])
        self.assertTrue(DummyTokenizer.last_instance.truncation_disabled)
        self.assertTrue(DummyTokenizer.last_instance.padding_disabled)

    def test_similar_lengths_are_embedded_together_and_padded_to_the_longest(self) -> None:
        provider = self.embeddings.OnnxMiniLmProvider("all-MiniLM-L6-v2")
        function = provider._embedding_function

        texts = ["w " * count for count in (40, 1, 300, 2)] + ["w w w"] * 30
        vectors = provider.embed(texts)
        self.assertEqual([vector[0] for vector in vectors], [float(len(text)) for text in texts])
        # Two special tokens each, and no more than the model window.
        self.assertEqual([(len(batch), length) for batch, length in function.batches], [(32, 5), (2, 256)])
        self.assertEqual(provider.embed([]), [])

    def test_a_search_during_indexing_does_not_change_the_padding(self) -> None:
        provider = self.embeddings.OnnxMiniLmProvider("all-MiniLM-L6-v2")
        function = provider._embedding_function
        function.during_call.append(lambda: provider.embed(["query"]))

        self.assertEqual(len(provider.embed(["one", "one two three"])), 2)
        self.assertEqual([length for _, length in function.batches], [3, 5])

    def test_ordinary_words_are_the_ones_the_model_knows_whole(self) -> None:
        provider = self.embeddings.OnnxMiniLmProvider("all-MiniLM-L6-v2")
        for word, known in (("setup", True), ("connection", True), ("nginx", False)):
            self.assertIs(provider.is_ordinary_word(word), known, word)

    def test_token_helpers_use_tokenizer(self) -> None:
        provider = self.embeddings.OnnxMiniLmProvider("all-MiniLM-L6-v2")

        # add_special_tokens=True adds two ids to the three word tokens.
        self.assertEqual(provider.token_count("one two three"), 5)
        self.assertEqual(provider.truncate_to_tokens("one two three four", 2), "tok0 tok1")
        self.assertEqual(
            provider.split_to_token_windows("one two three four five", 2),
            ["tok0 tok1", "tok2 tok3", "tok4"],
        )
        self.assertEqual(provider.truncate_to_tokens("anything", 0), "")
        self.assertEqual(provider.split_to_token_windows("anything", 0), [])


if __name__ == "__main__":
    unittest.main()

