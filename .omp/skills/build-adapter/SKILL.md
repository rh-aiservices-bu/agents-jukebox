---
name: build-adapter
description: Build an external service adapter for Emauria — data source adapters (PubMed, arXiv), LLM integration (OpenAI-compatible), TTS integration (ElevenLabs), or document processing (Docling). Copies the existing exemplar for its type and reuses the shared resilience primitives (rate limiter, retrying fetch, circuit breaker) instead of building new ones. Parameters come from the invocation - "<adapter-type> <service-name> [description]".
---
