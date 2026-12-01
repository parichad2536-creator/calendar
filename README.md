# ปฏิทิน ALT

Shared calendar for two people. A static web app (GitHub Pages) that stores data in Firebase Firestore and sends iPhone push notifications from a scheduled GitHub Action.

- `index.html`: the app. `config.js`: Firebase web config and the public push key (not secret).
- `sw.js`: service worker for push notifications and offline use.
- `scripts/send-reminders.mjs` + `.github/workflows/reminders.yml`: every 15 minutes, sends reminders that are due.
- `firestore.rules.example`: access rules to paste into Firebase console (fill in the two emails there, not here).

Secret (GitHub → Settings → Secrets and variables → Actions): `FIREBASE_SERVICE_ACCOUNT`, the whole service-account JSON file. The workflow creates the push key pair on its first run and stores it in Firestore at `config/push`.

Note: GitHub pauses scheduled workflows in a repository with no commits for 60 days. If reminders stop, re-enable the workflow in the Actions tab.
