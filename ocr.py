#!/usr/bin/env python3
"""
ocr.py — Apple Vision OCR for the Signal->Firestore song-ingest pipeline.

Usage:
    ocr.py <image-path>

Reads the image at argv[1], runs VNRecognizeTextRequest (accurate level) via
Apple's Vision framework, and prints each recognized text line to stdout
(one line per detected text observation, in Vision's default ordering).

Exit codes:
    0  success (including the case where no text was found -> empty stdout)
    1  bad usage (missing argument)
    2  file not found / not readable
    3  image could not be loaded / decoded
    4  Vision request failed
"""
import sys
import os


def main():
    if len(sys.argv) != 2:
        print("usage: ocr.py <image-path>", file=sys.stderr)
        sys.exit(1)

    image_path = sys.argv[1]

    if not os.path.isfile(image_path):
        print(f"error: file not found: {image_path}", file=sys.stderr)
        sys.exit(2)

    # Import here so a bad argv[1] fails fast without paying the import cost.
    try:
        from Quartz import (
            CIImage,
            CGImageSourceCreateWithURL,
            CGImageSourceCreateImageAtIndex,
        )
        from Foundation import NSURL
        import Vision
    except ImportError as e:
        print(f"error: missing dependency: {e}", file=sys.stderr)
        sys.exit(4)

    url = NSURL.fileURLWithPath_(image_path)
    image_source = CGImageSourceCreateWithURL(url, None)
    if image_source is None:
        print(f"error: could not open image: {image_path}", file=sys.stderr)
        sys.exit(3)

    cg_image = CGImageSourceCreateImageAtIndex(image_source, 0, None)
    if cg_image is None:
        print(f"error: could not decode image: {image_path}", file=sys.stderr)
        sys.exit(3)

    results_holder = {"observations": None, "error": None}

    def handler(request, error):
        if error is not None:
            results_holder["error"] = str(error)
            return
        results_holder["observations"] = request.results()

    request = Vision.VNRecognizeTextRequest.alloc().initWithCompletionHandler_(handler)
    request.setRecognitionLevel_(Vision.VNRequestTextRecognitionLevelAccurate)
    # No languages/correction restriction needed; let Vision auto-detect.
    request.setUsesLanguageCorrection_(True)

    handler_obj = Vision.VNImageRequestHandler.alloc().initWithCGImage_options_(
        cg_image, None
    )

    ok, err = handler_obj.performRequests_error_([request], None)
    if not ok:
        print(f"error: Vision request failed: {err}", file=sys.stderr)
        sys.exit(4)

    if results_holder["error"]:
        print(f"error: Vision request failed: {results_holder['error']}", file=sys.stderr)
        sys.exit(4)

    observations = results_holder["observations"] or []

    for obs in observations:
        candidates = obs.topCandidates_(1)
        if candidates and len(candidates) > 0:
            text = candidates[0].string()
            print(text)

    sys.exit(0)


if __name__ == "__main__":
    main()
