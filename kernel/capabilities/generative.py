"""生成式精修（实验模块，`toolbox.idphoto.generative_repair@1`）。

**红线突破（2026-10-22 用户确认）**：本模块引入扩散模型做「视线纠正」与「构图扩边」，
替代原「不引入生成式AI/图像修补模型」红线。隔离落地：

* 独立 capability，**默认状态 = 未接线桩**，/api/status 如实显示，前端默认不展示；
* 独立模型目录 `kernel/models/user/sd15-inpaint/`（多文件结构，不进单文件 BYOM 注册表）；
* 默认出图管线零改动（P1/P2 接线前，调用方只会拿到「未实现」）。
"""

from __future__ import annotations

from kernel.api.errors import KernelError
from kernel.shared import paths

# 实验模型目录：SD1.5 inpainting（fp16 unet + fp32 vae + fp16 text_encoder）
MODEL_DIR = paths.models_dir("user") / "sd15-inpaint"

_PIPE = None


def _model_ready() -> str | None:
    """返回缺什么（人话），齐了返回 None。P0 校验：三个权重文件 + 必要配置文件。"""
    need = {
        "unet/diffusion_pytorch_model.fp16.safetensors": "UNet（fp16）",
        "vae/diffusion_pytorch_model.bin": "VAE（fp32）",
        "text_encoder/model.fp16.safetensors": "文本编码器（fp16）",
    }
    for rel, label in need.items():
        if not (MODEL_DIR / rel).is_file():
            return f"缺 {label}：{MODEL_DIR / rel}（生成式实验模型未安装，"
            "模型多文件较大，安装一次即可）"
    return None


def _device():
    """M1 Pro 实测：MPS ≈ 1.4s/步（20 步 27s）；CPU fp16 卷积极慢（数分钟/步）。"""
    import torch
    if torch.backends.mps.is_available():
        return "mps"
    return "cpu"


def load_pipeline():
    """懒加载 diffusers 管线（fp32，权重从 fp16 文件上转；MPS 优先，CPU 兜底）。"""
    global _PIPE
    if _PIPE is not None:
        return _PIPE
    missing = _model_ready()
    if missing:
        raise FileNotFoundError(missing)

    import os
    import torch
    from diffusers import (UNet2DConditionModel, AutoencoderKL, DDIMScheduler,
                           StableDiffusionInpaintPipeline)
    from transformers import CLIPTextModel, CLIPTokenizer, CLIPImageProcessor

    dev = _device()
    unet = UNet2DConditionModel.from_pretrained(
        os.path.join(MODEL_DIR, "unet"), torch_dtype=torch.float32, variant="fp16")
    vae = AutoencoderKL.from_pretrained(
        os.path.join(MODEL_DIR, "vae"), torch_dtype=torch.float32, variant="fp16")
    text_encoder = CLIPTextModel.from_pretrained(
        os.path.join(MODEL_DIR, "text_encoder"), torch_dtype=torch.float32, variant="fp16")
    tokenizer = CLIPTokenizer.from_pretrained(os.path.join(MODEL_DIR, "tokenizer"))
    scheduler = DDIMScheduler.from_pretrained(os.path.join(MODEL_DIR, "scheduler"))
    feature_extractor = CLIPImageProcessor.from_pretrained(
        os.path.join(MODEL_DIR, "feature_extractor"))

    pipe = StableDiffusionInpaintPipeline(
        unet=unet, vae=vae, text_encoder=text_encoder, tokenizer=tokenizer,
        scheduler=scheduler, safety_checker=None, feature_extractor=feature_extractor,
        requires_safety_checker=False).to(dev)
    pipe.enable_attention_slicing()
    _PIPE = pipe
    return _PIPE


def inpaint_once(rgb, mask, prompt, *, negative_prompt="", steps=20, guidance=7.5,
                 seed=None) -> "PIL.Image.Image":
    """单次局部重绘：rgb HxWx3 uint8 + mask HxW uint8（255=重绘区）→ PIL 图。

    P0 冒烟用；P1/P2 的组合编排（构图判定/眼部蒙版/多候选择优）在接线时加。
    """
    from PIL import Image
    import numpy as np

    pipe = load_pipeline()
    if seed is not None:
        import torch
        torch.manual_seed(seed)
    return pipe(
        prompt=prompt,
        negative_prompt=negative_prompt or None,
        image=Image.fromarray(np.ascontiguousarray(rgb)),
        mask_image=Image.fromarray(np.ascontiguousarray(mask)),
        num_inference_steps=steps,
        guidance_scale=guidance,
        num_images_per_prompt=1,
    ).images[0]


def generative_repair(ctx, input: dict) -> dict:
    """`toolbox.idphoto.generative_repair@1`（实验）—— 目前是**未接线桩**。

    P0 骨架只负责把模型就绪状态如实说出来；P1（构图扩边）/ P2（视线重绘）接线后，
    input 才接受 {image, gaze, compose, target_head_ratio}。桩不悄悄返回假结果。
    """
    missing = _model_ready()
    if missing:
        ctx.note_weight_missing("GEN_MODEL_MISSING", missing)
        raise KernelError("BAD_REQUEST", missing, retryable=False,
                          details={"module": "generative", "phase": "P0 未接线"})
    raise KernelError(
        "CAPABILITY_NOT_IMPLEMENTED",
        "生成式精修实验模块已登记，但 P1/P2 尚未接线（本模块 P0 = 模型就绪验证）。"
        "接线后 input 形态：{image, gaze, compose, target_head_ratio}。",
        retryable=False, details={"phase": "P0 未接线",
                                  "model_ready": {k: (MODEL_DIR / k).is_file()
                                                  for k in (
                                                      "unet/diffusion_pytorch_model.fp16.safetensors",
                                                      "vae/diffusion_pytorch_model.bin",
                                                      "text_encoder/model.fp16.safetensors")}})


def register(REGISTRY) -> None:
    REGISTRY.add(
        name="toolbox.idphoto.generative_repair", version="1", module="generative",
        title="生成式精修（实验：视线纠正 + 构图扩边）", handler=generative_repair,
        weights=(), state="not_implemented",
        input={"image": "句柄", "gaze": "bool，视线纠正（P2）",
               "compose": "bool，构图扩边（P1）", "target_head_ratio": "number，默认 0.50"},
        note="实验模块，默认未接线。模型在 kernel/models/user/sd15-inpaint/（SD1.5 "
             "inpainting，约 2.3GB）。P0=模型就绪验证，P1=构图扩边，P2=视线重绘。")
