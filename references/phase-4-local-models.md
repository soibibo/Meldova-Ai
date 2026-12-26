# Phase 4: Local models

## Runtime
Support an existing Ollama or LM Studio through the OpenAI-compatible provider. Add a managed `llama-server` (llama.cpp) download with builds for CPU, Vulkan (broad GPU support) and CUDA. Verify checksums. Bind to 127.0.0.1 with a random API key.

## Hardware detection
Read total and free RAM, CPU instruction support, cores, GPU and VRAM, free disk.

## Starting profiles (tune by benchmarking)
| Machine | Model size (4-bit) | Context |
|---|---|---|
| 16 GB RAM, CPU only | 3B to 4B; 7B to 8B as "slow" | 4k to 8k |
| 16 GB + 4 to 6 GB VRAM | 7B to 8B, partial GPU offload | 8k |
| 16 GB + 8 to 12 GB VRAM | 8B to 14B | 8k to 16k |
| 32 GB+ or 16 GB+ VRAM | larger, benchmark first | 16k+ |

## Tasks
1. Model manager: recommend, download with resume, checksum, delete; show size, licence and expected memory.
2. Auto settings: GPU layers, threads, context, memory mapping. Keep at least 4 GB RAM free for Windows.
3. One model loaded at a time; unload when idle or before a render.
4. Benchmark button showing tokens per second; fall back from GPU to CPU on failure.
5. Tell users small models are weak at agent work; let them use a cloud model for the agent and local for chat.

## Local images (optional)
`stable-diffusion.cpp`, offered only when the hardware passes a test. Local video is out of scope for this hardware target.

## Acceptance
- On a 16 GB CPU-only PC, the recommended model loads and replies without heavy swapping.
