# Files Macroscope skips during code review and in Check Run Agents.

# This file REPLACES Macroscope's built-in defaults rather than extending them,

# so the defaults are reproduced below (from docs.macroscope.com, Code Review),

# followed by this repository's own entries at the end.

# One glob per line; not Markdown, and excluded from make fmt for that reason.

# ---- Macroscope defaults ----

# === Vendored / dependency directories ===

**/.git/**
**/**pycache**/**
**/.pytest_cache/**
**/.mypy_cache/**
**/.ruff_cache/**
**/venv/**
**/.venv/**
**/node_modules/**
**/site-packages/**
**/.pnpm-store/**
**/**Snapshots**/**
**/**snapshots**/**
**/.agents/skills/**
**/.claude/skills/**
**/.github/skills/**
**/bower_components/**
**/jspm_packages/**
**/.next/**
**/.svelte-kit/**
**/.nuxt/**
**/.output/**
**/.vercel/**
**/.angular/**
**/vendor/**
**/\_vendor/**
**/third_party/**
**/Pods/**
**/.bundle/**

# === Root-anchored ambiguous directories ===

build/**
out/**
env/**
ENV/**

# === Generated / build-output directories (match anywhere) ===

**/target/**
**/dist/**
**/generated/**
**/intermediates/**
**/generated_sources/**
**/generated-sources/**
**/generated-src/**
**/src/main/generated/**

# === Minified build output ===

**/_.min.js
\*\*/_.min.css
**/*.bundle.js

# === Yarn PnP loader files ===

**/.pnp.cjs
**/.pnp.loader.mjs

# === Generated protobuf / codegen files ===

**/*_pb.d.ts
**/*_pb.js
**/*.pb.go
**/*_pb2.py
**/*_pb2_grpc.py
**/*_pb2.pyi
**/*.grpc.swift
**/*.pb.swift
**/*.sql.go
**/*.designer.cs
**/*.g.dart
**/*.pb.dart
**/*_pb.rb
**/*.d.ts
**/*.gen.ts
**/*.gen.tsx
**/*.gen.js
**/*.gen.jsx

# === Package manager files ===

**/go.mod
**/package.json
**/_.pbxproj
\*\*/_.xcstrings
**/_.strings
\*\*/_.properties
**/pom.xml
**/Package.swift
**/bun.lock
**/.eslintrc
**/.eslintignore

# === Lock / sum files ===

**/go.sum
**/package-lock.json
**/pnpm-lock.yaml
**/yarn.lock
**/Package.resolved

# === Images ===

**/_.jpg
\*\*/_.jpeg
**/_.png
\*\*/_.gif
**/_.svg
\*\*/_.ico
**/_.webp
\*\*/_.bmp
**/*.tiff

# === Fonts ===

**/_.woff
\*\*/_.woff2
**/_.ttf
\*\*/_.eot
**/*.otf

# === Media ===

**/_.mp3
\*\*/_.mp4
**/_.wav
\*\*/_.avi
**/_.mov
\*\*/_.mkv
**/_.flac
\*\*/_.ogg
**/*.srt

# === Archives ===

**/_.zip
\*\*/_.tar
**/_.gz
\*\*/_.rar
**/_.7z
\*\*/_.bz2

# === Documents ===

**/_.pdf
\*\*/_.doc
**/_.docx
\*\*/_.xls
**/_.xlsx
\*\*/_.ppt
**/*.pptx

# === Data / serialized ===

**/_.db
\*\*/_.sqlite
**/_.sqlite3
\*\*/_.parquet
**/_.avro
\*\*/_.arrow
**/_.npy
\*\*/_.pkl
**/*.jsonl

# === ML models ===

**/_.onnx
\*\*/_.tflite
**/_.h5
\*\*/_.safetensors

# === Compiled / binary ===

**/_.exe
\*\*/_.dll
**/_.so
\*\*/_.dylib
**/_.bin
\*\*/_.pyc
**/_.class
\*\*/_.o
**/_.a
\*\*/_.wasm

# === Certificates / keys ===

**/_.cer
\*\*/_.pem
**/*.p12

# === Platform-specific / non-reviewable ===

**/_.stringsdict
\*\*/_.snap
**/_.adoc
\*\*/_.arb
**/_.lock
\*\*/_.po
**/_.fbx
\*\*/_.log
**/_.xib
\*\*/_.meta
**/_.kml
\*\*/_.prefab
**/_.eml
\*\*/_.csv
**/_.grpc.reflection
\*\*/_.js.map

# === Go ===

**/*_test.go

# === TypeScript / JavaScript ===

**/_.test.ts
\*\*/_.test.tsx
**/_.test.js
\*\*/_.test.jsx
**/_.test.mjs
\*\*/_.test.cjs
**/_.test.mts
\*\*/_.test.cts
**/_.spec.ts
\*\*/_.spec.tsx
**/_.spec.js
\*\*/_.spec.jsx
**/_.spec.mjs
\*\*/_.spec.cjs
**/_.spec.mts
\*\*/_.spec.cts
**/_.e2e.ts
\*\*/_.e2e.tsx
**/_.e2e.js
\*\*/_.e2e.jsx
**/_.e2e.mjs
\*\*/_.e2e.cjs
**/_.integration.ts
\*\*/_.integration.tsx
**/_.integration.js
\*\*/_.integration.jsx
**/_.integration.mjs
\*\*/_.integration.cjs
**/**tests**/**

# === Python ===

**/test_*.py
**/*_test.py

# === Java / Kotlin ===

**/*Test.java
**/*Tests.java
**/*Spec.java
**/*IT.java
**/*ITCase.java
**/*Test.kt
**/*Tests.kt
**/*Spec.kt
**/*IT.kt
**/*ITCase.kt
**/src/test/java/**
**/src/test/kotlin/**
**/src/androidTest/**
**/src/integrationTest/**

# === Swift ===

**/*Tests.swift
**/*UITests.swift
*_/*Tests/*_
*_/*UITests/*_

# === Rust ===

**/tests/*.rs
**/*_test.rs
**/test_*.rs

# === Ruby ===

**/*_test.rb
**/*_spec.rb
**/test_*.rb

# === Generic test directories ===

**/test/**
**/tests/**
**/spec/**
**/specs/**
**/e2e/**

# ---- game-data-api ----

package-lock.json
packages/client/src/generated/**
docs/evidence/**
docs/nintendo-update-evidence/**
test/fixtures/**
