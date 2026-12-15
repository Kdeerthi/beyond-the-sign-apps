# Beyond the Sign

Two standalone Next.js apps share PostgreSQL study sessions. Recycling Audit sets the station plan and captures measurements and photos. Trash Capture uses a browser camera and a locally loaded ONNX model to count bottles and cans.

## Run locally

Use Node 22 and npm. In separate terminals, run the following from the repository root.

```bash
cd audit && npm ci && npm run dev -- --port 3000
```

```bash
cd trash && npm ci && npm run dev -- --port 3001
```

Run `npm run build` inside each app to check compilation. Each folder has its own copy of shared code. Apply shared changes to both and compare with `diff -ru audit/shared trash/shared`.

## Testing

Use synthetic data only. The sign-in screen builds without secrets. Integration tests need an authorized private environment. Never commit credentials, real photos, model weights, participant details or data exports.

- Apply schema.sql to an isolated test PostgreSQL database. Both servers use the same DATABASE_URL and STUDY_MODE=test.
- Configure SESSION_SECRET and RESEARCH_USERS_JSON privately on each server. Research users have name, email, role and keyHash, a SHA-256 hex digest of a random access key. Keep access keys separate from the repository.
- The Google integration uses server-only GOOGLE_CREDENTIALS_JSON, MASTER_SHEET_ID, SIGNUP_SHEET_ID, PHOTO_REVIEW_GRID_ID and PHOTOS_FOLDER_ID. The gallery is restricted to the configured QA workbook by a SHA-256 comparison. Its BTS Photos grid holds 32 images. Blind review of gallery photos is blocked to protect master access.
- Set up the same date and site in both apps. Save a test station plan in Audit, check it in Trash, update a synthetic count, then reload Audit. Verify the same record and version in PostgreSQL and BTS Records. Check that a photo retry keeps its ID.

## Camera work

Use a separate laptop and USB webcam per station. Test the ONNX input, label order and line crossing with known objects. Check for missed and double counts. The current test build records local clips. Implement and verify a live-only path before field use. Keep field collection and field video disabled.

## Preview releases

Use a feature branch and a pull request. An authorized maintainer can run `bash preview.sh` with the Vercel CLI from a reviewed checkout. It deploys each app from its own directory to Preview only. Automatic Git deployment is disabled at the repository root. Do not promote these builds or connect field resources.
