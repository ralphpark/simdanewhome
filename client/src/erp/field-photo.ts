export async function preparePhoto(file: File) {
  if (file.size > 12 * 1024 * 1024) throw Error("12MiB 이하 사진을 선택해 주세요.");
  if (typeof createImageBitmap !== "function") {
    throw Error("사진을 해독할 수 없습니다. JPEG로 다시 선택하거나 촬영해 주세요.");
  }
  const image = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => {
    throw Error("JPEG로 다시 선택하거나 촬영해 주세요.");
  });
  try {
    if (image.width * image.height > 50_000_000) throw Error("50메가픽셀 이하 사진을 선택해 주세요.");
    const encode = async (side: number, quality: number) => {
      const canvas = document.createElement("canvas"), context = canvas.getContext("2d");
      if (!context) throw Error("사진을 변환할 수 없습니다.");
      for (let pass = 0; pass < 8; pass++) {
        const scale = Math.min(1, side / Math.max(image.width, image.height));
        canvas.width = Math.max(1, Math.round(image.width * scale));
        canvas.height = Math.max(1, Math.round(image.height * scale));
        context.fillStyle = "white";
        context.fillRect(0, 0, canvas.width, canvas.height);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        const blob = await new Promise<Blob | null>((ok) => canvas.toBlob(ok, "image/jpeg", quality));
        if (blob?.type === "image/jpeg" && blob.size <= 524288) {
          return new Promise<string>((ok, fail) => {
            const r = new FileReader();
            r.onload = () => ok(String(r.result).split(",")[1]);
            r.onerror = () => fail(Error("사진을 다시 읽어 주세요."));
            r.readAsDataURL(blob);
          });
        }
        side = Math.floor(side * .8);
        quality = Math.max(.45, quality - .07);
      }
      throw Error("사진을 줄일 수 없습니다. JPEG로 다시 선택하거나 촬영해 주세요.");
    };
    return { archive: await encode(1600, .8), report: await encode(1024, .7) };
  } finally {
    image.close();
  }
}
