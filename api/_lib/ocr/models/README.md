# OCR models

PaddleOCR PP-OCRv6 medium text detection (`det.onnx`) and recognition (`rec.onnx`), converted from the PaddlePaddle
models with paddle2onnx 2.1.0 and stored in half precision (fp16). `dict.json` is the recognition model's character list.

Source: PaddlePaddle/PaddleOCR, Apache License 2.0. Used by `../reader.js` for the production module's parts-list capture.
