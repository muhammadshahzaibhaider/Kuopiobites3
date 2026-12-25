# Kuopio Bites — Frontend

Next.js + TypeScript + Tailwind + Framer Motion. Renders UI only: **no business logic,
no database access, no secrets**. All real data flows through the typed client in
`src/lib/api.ts` → `src/lib/http.ts`. In the browser, `fetch` uses same-origin `/api`
(cookies stay on www). Set `API_UPSTREAM_URL` on the Next.js service at runtime.
The server forwards API and media requests to this Express origin. Existing
deployments can still read `NEXT_PUBLIC_API_BASE_URL` at runtime during migration.
Keep credentials in the backend service's environment.

## Run
```
npm install
cp .env.example .env   # local API origin for the Next.js server
npm run dev            # :3000
```

## Rules of this codebase
- Prices shown always come from `POST /api/cart/price` (server is the price authority).
- Auth = HttpOnly cookies from `POST /api/auth/*` (CSRF on mutations). Customer sessions grant zero admin rights.
- Menu/categories/settings/translations hydrate from the backend at boot
  (bundled `lib/menu.ts` remains only as an offline first-paint fallback).
