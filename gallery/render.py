"""Regenerate the annotated figures from the saved linear red readbacks."""
from pathlib import Path
import csv
import gzip
import hashlib
import json

import flip_evaluator
import numpy as np
from PIL import Image, ImageDraw, ImageFont
from skimage.metrics import structural_similarity

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
DEVICES = {
    "dlss-nvidia": "DLSS  /  RTX 4080",
    "fsr-nvidia": "FSR 3.1.4  /  RTX 4080",
    "fsr-amd": "FSR 3.1.4  /  Radeon Graphics",
}


def load(folder):
    meta = json.loads((folder / "report.json").read_text(encoding="utf-8"))
    raw = gzip.decompress((folder / "red.f16.gz").read_bytes())
    if hashlib.sha256(raw).hexdigest() != meta["sha256"]:
        raise ValueError(f"Readback checksum mismatch in {folder}")
    return meta, np.frombuffer(raw, dtype="<f2").astype(np.float64)


def cases(device):
    meta, red = load(ROOT / "motion" / "results" / device)
    y, x = np.mgrid[444:636, 832:1088]
    frames = red.reshape(len(meta["speeds"]), len(meta["modes"]), *x.shape)
    for (vx, vy), planes in zip(meta["speeds"], frames, strict=True):
        direction = {(3.25, 0): "right", (-3.25, 0): "left",
                     (0, 3.25): "down", (0, -3.25): "up"}[vx, vy]
        a = 2 * np.pi * ((x + 0.5) / 1.5 - 17 * vx)
        b = 2 * np.pi * ((y + 0.5) / 1.5 - 17 * vy)
        ref = (0.5 + 0.13 * np.sin(a/43 + b/17) + 0.10 * np.cos(b/31 - a/59)
               + 0.09 * np.cos(a/6 + b/13) + 0.08 * np.sin(a/3 + b/47)
               + 0.05 * np.sin(b/4 - a/67))
        yield direction, ref, dict(zip(meta["modes"], planes, strict=True))

    for axis, suffix in [("X", ""), ("Y", "-y")]:
        meta, red = load(ROOT / "results" / (device + suffix))
        report = meta["report"]
        if report.get("axis", "X") != axis:
            raise ValueError("Unexpected jitter axis")
        pairs = red.reshape(3, 2, 312, 1872)
        detail = 0.5 + (pairs[:, 0] - pairs[:, 1]) / 2
        p = np.arange(24, 1896) if axis == "X" else np.arange(744, 1056)[:, None]
        ref = 0.5 + 0.25 * np.sin(np.pi * ((p + 0.5) / 1.5 - 0.5))
        yield "jitter-" + axis.lower(), np.broadcast_to(ref, detail.shape[1:]), dict(
            zip(["declared", "reversed", "zero"], detail, strict=True))


def gray_rgb(plane):
    if not (0 <= plane.min() <= plane.max() <= 1):
        raise ValueError("Expected linear LDR samples")
    return np.repeat(plane.astype(np.float32)[:, :, None], 3, axis=2)


def score(ref, test):
    rmse = np.sqrt(np.mean((test - ref)**2))
    psnr = -20 * np.log10(rmse)
    ssim = structural_similarity(ref, test, data_range=1, gaussian_weights=True,
                                 sigma=1.5, use_sample_covariance=False)
    heat, mean, _ = flip_evaluator.evaluate(
        gray_rgb(ref), gray_rgb(test), "LDR", inputsRGB=False,
        applyMagma=True, parameters={"ppd": 67.0})
    return (rmse, psnr, ssim, mean), heat


def crop(plane):
    y, x = plane.shape[0] // 2, plane.shape[1] // 2
    a = plane[y-96:y+96, x-128:x+128]
    if a.ndim == 2:
        a = np.where(a <= 0.0031308, 12.92*a, 1.055*a**(1/2.4) - 0.055)
    return Image.fromarray(np.rint(255*a).astype(np.uint8))


def figure(device, case, ref, planes, scores, maps):
    jitter = case.startswith("jitter-")
    base = "declared" if jitter else "input"
    title = case.upper().replace("-", " ") if jitter else "MOVING " + case.upper()
    img = Image.new("RGB", (840, 588), "#10151e")
    draw = ImageDraw.Draw(img)

    def label(x, y, value, color="#f0f4fb", size=16):
        font = ImageFont.load_default(size=size)
        if x + font.getlength(value) > img.width - 12:
            raise ValueError(f"Caption too wide: {value}")
        draw.text((x, y), value, fill=color, font=font, anchor="lt")

    label(20, 20, DEVICES[device], size=22)
    label(564, 23, title, "#a4c8ed", 17)
    label(20, 62, "Reference detail" if jitter else "Reference")
    img.paste(crop(ref), (20, 88))
    label(20, 304, "LDR-FLIP", size=19)
    label(20, 335, "Error vs. reference", "#ced8e7")
    label(20, 365, "Dark = smaller error", "#acbace")
    label(20, 389, "Bright = larger error", "#acbace")
    label(20, 436, "67 pixels per degree", "#acbace")
    label(20, 482, "Linear red as grayscale", "#acbace")
    label(20, 512, "Scores over 1872 x 312" if jitter else "Scores over 256 x 192", "#acbace")
    label(20, 542, "Center crop shown" if jitter else "Full crop shown", "#acbace")
    for x, key, name, color in [
        (292, base, "Declared jitter" if jitter else "Current to previous", "#77e2c4"),
        (564, "reversed", "Reversed jitter" if jitter else "Previous to current", "#ffb382"),
    ]:
        rmse, psnr, ssim, mean = scores[key]
        label(x, 62, name, color)
        img.paste(crop(planes[key]), (x, 88))
        label(x, 299, f"PSNR  {psnr:.2f} dB     SSIM  {ssim:.4f}", size=15)
        label(x, 325, f"RMSE  {rmse:.5f}", color, 16)
        img.paste(crop(maps[key]), (x, 355))
        label(x, 561, f"Mean FLIP  {mean:.4f}", size=15)
    img.save(HERE / f"{device}-{case}.png")


def main():
    with (HERE / "metrics.csv").open("w", newline="", encoding="utf-8") as out:
        writer = csv.writer(out, lineterminator="\n")
        writer.writerow(["capture", "case", "mode", "rmse", "psnr_db", "ssim", "mean_ldr_flip"])
        for device in DEVICES:
            for case, ref, planes in cases(device):
                scores, maps = {}, {}
                for mode, plane in planes.items():
                    scores[mode], maps[mode] = score(ref, plane)
                    writer.writerow([device, case, mode, *(f"{v:.8f}" for v in scores[mode])])
                figure(device, case, ref, planes, scores, maps)
                print(device, case, flush=True)


if __name__ == "__main__":
    main()
