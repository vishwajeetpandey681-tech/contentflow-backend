# CSR Studio — Backend

Node.js (Express) API for **CSR Studio**: auth, RSS scraping, article extraction (Mozilla Readability), rewrite pipeline, and WordPress publish. Data is stored in `data.json`; optional `.env` for JWT and OpenAI.

## Quick start

```bash
cp .env.example .env   # edit if needed
pnpm install
pnpm dev
```

## Project

- **Frontend:** Next.js app in sibling folder `csr-studio-frontend` (separate repo).
- **Git workflow (Desktop ↔ Laptop):** see [GIT-WORKFLOW.md](./GIT-WORKFLOW.md).
