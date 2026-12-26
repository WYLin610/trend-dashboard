# Personal Portfolio Dashboard

A private, password-protected dashboard for a rules-based portfolio tracker.

- **Hosting:** static site on GitHub Pages.
- **Privacy:** the published data file is encrypted with AES-256-GCM. The key is derived from the owner's passphrase in the browser via PBKDF2-SHA256; the passphrase is never sent to this repository or to GitHub.
- **Updates without a personal server:** the encrypted bundle contains the verified confirmed starting state. Whenever the owner unlocks the page (and every 60 seconds while it stays visible), the browser fetches the public official NAV history and deterministically replays the documented rules from that checkpoint to the latest available close. The page therefore keeps working and current without the owner's computer, a tunnel, or a server-side cron job. Market-data JavaScript runs in an isolated Worker with no access to the decrypted dashboard.
- **Storage:** no plaintext portfolio or monitoring state is stored in git history, workflow logs, or artifacts.
- **Scope:** read-only monitoring and reminders. It does not connect to a broker and cannot place orders.

This is a personal record, not investment advice. Historical results do not guarantee future returns.
