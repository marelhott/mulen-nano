"""Kandinsky ImageSR 2.0 na Modalu (Mulen Nano → AI Upscaler).

Nasazení:  MODAL_PROFILE=mailhospodarsky modal deploy modal_services/kandinsky_sr.py

Prohlížeč volá službu přímo (výstupy jsou větší, než pustí Vercel). Přístup má jen ten, kdo má
platný token Databanky: služba si ho nechá ověřit aplikací, takže tu není žádné další tajemství.
"""
import base64
import hashlib
import io
import time

import modal

MODEL_ID = "kandinskylab/Kandinsky-ImageSR-2.0"
MODEL_REVISION = "44f95143faaac940723baba66e82ad01e8f0cba7"
RUNTIME_COMMIT = "2f1c5b2202d4e8381a6a12e1c5fa1f8601924d20"
MODEL_DIR = "/models/kandinsky-imagesr"
APP_ORIGIN = "https://mulen-nano.vercel.app"
MAX_OUTPUT_SIDE = 8192
MAX_UPLOAD_BYTES = 25_000_000

app = modal.App("mulen-kandinsky-sr")


def download_weights():
    from huggingface_hub import snapshot_download

    snapshot_download(
        MODEL_ID, revision=MODEL_REVISION, local_dir=MODEL_DIR,
        allow_patterns=["model_index.json", "transformer/*.json", "transformer/*.safetensors", "vae/*"],
    )


gpu_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git")
    .pip_install("torch==2.10.0", index_url="https://download.pytorch.org/whl/cu128")
    .pip_install(f"git+https://github.com/kandinskylab/kandinsky-image-sr.git@{RUNTIME_COMMIT}", "diffusers==0.41.0")
    .run_function(download_weights)
)
web_image = modal.Image.debian_slim(python_version="3.11").pip_install("fastapi[standard]==0.115.12", "httpx==0.28.1")


@app.cls(image=gpu_image, gpu=["L4", "A10G"], memory=24576, timeout=900, scaledown_window=60, max_containers=1)
class Upscaler:
    @modal.enter()
    def load(self):
        import torch
        from kandinsky_image_sr import KandinskyImageSRPipeline

        self.pipe = KandinskyImageSRPipeline.from_pretrained(MODEL_DIR, dtype=torch.bfloat16, local_files_only=True).to("cuda")

    @modal.method()
    def run(self, data: bytes, scale: int, creativity: int) -> dict:
        from PIL import Image, ImageOps

        started = time.monotonic()
        image = ImageOps.exif_transpose(Image.open(io.BytesIO(data))).convert("RGB")
        limit = MAX_OUTPUT_SIDE // scale
        if max(image.size) > limit:
            image.thumbnail((limit, limit), Image.LANCZOS)
        result = self.pipe(image, upscale_factor=scale, creativity=creativity).images[0]
        out = io.BytesIO()
        # Velké výstupy jako PNG přerostou desítky MB, proto nad 20 Mpx kvalitní JPEG.
        if result.width * result.height > 20_000_000:
            result.save(out, "JPEG", quality=95, subsampling=0)
            mime = "image/jpeg"
        else:
            result.save(out, "PNG")
            mime = "image/png"
        return {"data": out.getvalue(), "mime": mime, "seconds": round(time.monotonic() - started, 1)}


@app.function(image=web_image, timeout=120)
@modal.concurrent(max_inputs=20)
@modal.asgi_app()
def api():
    import httpx
    from fastapi import FastAPI, HTTPException, Request, Response
    from fastapi.middleware.cors import CORSMiddleware

    web = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
    web.add_middleware(
        CORSMiddleware, allow_origins=[APP_ORIGIN], allow_origin_regex=r"http://localhost:\d+",
        allow_methods=["GET", "POST"], allow_headers=["authorization", "content-type"], expose_headers=["x-seconds"],
    )
    verified: dict[str, float] = {}

    async def require_login(request: Request):
        header = request.headers.get("authorization", "")
        if not header.startswith("Bearer ") or len(header) > 2000:
            raise HTTPException(401, "Přihlas se PINem ke knihovně.")
        key = hashlib.sha256(header.encode()).hexdigest()
        if verified.get(key, 0) > time.monotonic():
            return
        # Prázdný požadavek: s platným tokenem skončí na validaci (400), bez něj na 401.
        async with httpx.AsyncClient(timeout=15) as client:
            reply = await client.post(f"{APP_ORIGIN}/api/r2-presign", json={}, headers={"Authorization": header})
        if reply.status_code != 400:
            raise HTTPException(401, "Přihlášení vypršelo nebo chybí. Přihlas se PINem ke knihovně.")
        verified[key] = time.monotonic() + 600

    @web.post("/submit")
    async def submit(request: Request):
        await require_login(request)
        body = await request.json()
        scale, creativity = body.get("scale"), body.get("creativity")
        if scale not in (1, 2, 4) or not isinstance(creativity, int) or not 0 <= creativity <= 8:
            raise HTTPException(400, "Neplatné zvětšení nebo kreativita.")
        try:
            data = base64.b64decode(str(body.get("image", "")).split(",")[-1], validate=True)
        except ValueError:
            raise HTTPException(400, "Neplatný obrázek.")
        if not data or len(data) > MAX_UPLOAD_BYTES:
            raise HTTPException(413, "Obrázek chybí nebo je větší než 25 MB.")
        call = await Upscaler().run.spawn.aio(data, scale, creativity)
        return {"id": call.object_id}

    @web.get("/result/{call_id}")
    async def result(call_id: str, request: Request):
        await require_login(request)
        try:
            output = await modal.FunctionCall.from_id(call_id).get.aio(timeout=0)
        except TimeoutError:
            return Response(status_code=202)
        except Exception as error:  # noqa: BLE001 - chybu modelu je potřeba ukázat uživateli
            raise HTTPException(500, f"Kandinsky selhal: {str(error)[:300]}")
        return Response(output["data"], media_type=output["mime"], headers={"x-seconds": str(output["seconds"])})

    return web
