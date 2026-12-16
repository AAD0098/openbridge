# openbridge website

The openbridge landing page (React + Vite + Tailwind CSS v4).

```bash
npm install
npm run dev      # http://localhost:5173
npm run build    # production build in dist/
npm run typecheck
```

The page lives in `src/components/ui/openbridge-landing.tsx`; `src/App.tsx` renders it with the OpenBridge word and repository. Brand assets stay in `../assets/` and are imported by the component, so Vite fingerprints them into the build.

Deploying: `.github/workflows/pages.yml` builds this folder and uploads `website/dist`.
