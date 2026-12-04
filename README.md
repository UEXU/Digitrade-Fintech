<div align="center">
<img width="1200" height="475" alt="GHBanner" src="https://github.com/user-attachments/assets/0aa67016-6eaf-458a-adb2-6e31a0763ed6" />
</div>

# Run and deploy your AI Studio app

This contains everything you need to run your app locally.

View your app in AI Studio: https://ai.studio/apps/884b7237-a8f6-4393-859a-552be47325a8

## Run Locally

**Prerequisites:**  Node.js


1. Install dependencies:
   `npm install`
2. Set the `GEMINI_API_KEY` in [.env.local](.env.local) to your Gemini API key
3. Run the app:
   `npm run dev`

## Secrets — read before deploying

- **Never** put `GEMINI_API_KEY` (or any `VITE_*GEMINI*` variable) in Vercel or in `vite.config.ts` `define`.
  Everything Vite bundles is downloaded by every visitor. A key leaked this way was revoked by Google in Dec 2026.
- Translation runs in the Supabase Edge Function `supabase/functions/translate`:
  ```bash
  supabase link --project-ref <project-ref>
  supabase secrets set GEMINI_API_KEY=<key>
  supabase functions deploy translate --no-verify-jwt   # sb_publishable_ keys are not JWTs
  ```
- `npm run build` runs `postbuild` → `scripts/check-key-leak.mjs dist`, which fails the build if a
  Google / Supabase-secret / OpenAI / Anthropic key ends up in `dist/`.
- The `translations` table is read-only for visitors (`supabase_translations_lockdown.sql`).
  `supabase_security_check.sql` lists RLS status, policies and admin accounts.
