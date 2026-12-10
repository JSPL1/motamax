# Motamax India — Website

Static website for **Motamax India Private Limited** (Bhubaneswar, Odisha) — Solution Architecture, Automation and Infrastructure Development.

- `index.html` — home: animated capability map, client strip, key numbers, links to every page
- `about.html` — mission, vision, values, delivery process, credentials
- `services.html` — 3 domains + detailed expertise
- `solutions.html` — featured solutions from the posters: body-worn cameras, CCTV solutions architect, switch automation (Aroscai panels), Aroscai smart home (posters in `assets/solutions/`)
- `maxtap.html` — the MaxTap attendance app: features and screenshots (`assets/maxtap/`, demo data only; no prices and nothing from the owner console)
- `industries.html` — 11 sectors with solutions and clients served
- `stories.html` — success stories with sector filter
- `clients.html` — key clients
- `work.html` — site photo gallery with lightbox
- `contact.html` — addresses, phone, WhatsApp, email, enquiry form
- `login.html` — login page with a Back button
- `css/style.css`, `css/motion.css`, `css/pages.css` — glass design system, animations, page layouts
- `js/main.js` — content data and interactions
- `assets/` — logo, site photos and the downloadable company profile PDF

## Enquiry portal

- Website visitors choose an enquiry type (quotation, site survey, call-back, AMC/support, brochure, vendor/partner) on **Contact** or via the floating **Enquire** button on every page.
- Staff log in at `/login.html` → `/portal/`.
  - **Tele-callers** see the *Open pool*, **take** enquiries into *My bucket*, update status (New → Contacted → Follow-up → Site visit → Quotation sent → Won / Lost), set follow-ups, add call notes and email the customer.
  - **Admins** also see every enquiry, who took it, team performance graphs, CSV export, team management and mail settings.
- **Mail settings** (admin): SMTP for sending (with optional IMAP to save a copy in the Sent folder). Emails can attach the company brochure; brochure requests from the website are answered automatically.

## Complaint management (service)

Under **Service & complaints** in the portal (`pyserver/complaints.py`, `server/complaints.js`, `portal/complaints.js`):

- **Who can use it:** admins and tele-callers see every complaint; **field engineers** (role *Field engineer*) log in to the same portal but see only the complaints they are on or registered, never the enquiry CRM. Anyone signed in can register a complaint, also straight from an enquiry.
- **Life cycle:** new → assigned → acknowledged → travelling → at site → on hold → restored → resolved (root cause, action taken, tested by) → closed (customer rating) → reopen / cancel. Every step is in the history.
- **Pending with whom and why:** each complaint records who holds it (service desk, engineer, Stores, OEM, customer), the hold reason, next action and follow-up date, and the time spent with each party.
- **TAT:** response, attendance, restoration and resolution targets per priority P1–P4 (Complaint settings); the clock can pause while the complaint waits on the customer. Overdue complaints escalate automatically (L1 overdue, L2 50% past target, L3 100% past target) or by hand.
- **Visits & photos:** each visit with arrival position; before/after photos (JPG/PNG/WebP, max 8 MB, 30 per complaint) stored in `data/complaint-photos/`.
- **Repeat faults:** same customer + category + serial number (or site + asset) within the repeat window (default 90 days) is flagged.
- **MIS reports** (CSV export and print): daily pending register, customer service report, TAT & escalation, waiting time by party, repeat faults, engineer workload. Plus a service dashboard.
- **Client logins** (role *Client*, created by an admin under **Clients & engineers**): a client sees only the Service section — their own complaints, an overview and MIS reports for their own complaints, and My account. They register complaints by choosing from the predefined complaint types (10 most common shown first), can message the service desk, add photos, and confirm & close (with rating) or reopen a resolved complaint. Clients and field engineers need an email and a 10-digit mobile number and log in with either (the mobile number is their username; "+91" and spaces are ignored). Client profile: company, contact person, phone, email, address, GSTIN, sites, contract and dates, CC emails, fixed engineer(s).
- **Level 1 / Level 2 engineers per client:** a client's new complaints are assigned automatically to the first active **Level 1** engineer (or a Level 2 engineer if no Level 1 is active), unless an admin picks someone else or an engineer self-assigns. Escalating a complaint to Level 2 or 3 adds the client's **Level 2** engineers to it and emails them. Level 1 and Level 2 engineers see all complaints of their clients.
- **Import client list:** on Clients & engineers, admins import all clients at once from Excel (.xlsx), CSV or rows pasted from Excel (template provided). Rows are checked first; a client whose mobile or email already exists is updated, not duplicated. Level 1 / Level 2 engineers are given by mobile, email or name. New clients can get a welcome email with a link to set their password.
- **Complaint types:** 30 predefined types, each with a category and default priority (which sets the TAT); edit them in Complaint settings and tick which appear as the most common.
- **Emails:** on registered, engineer assigned, resolved and closed, each person gets their own email — the client (login email, CC emails, complaint contact), the engineer, and optionally a service desk copy. They are sent from the complaint mailbox in Complaint settings (prefilled for the GoDaddy mailbox `maxtap@motamaxindia.com`: SMTP `smtpout.secureserver.net` 465 SSL, IMAP `imap.secureserver.net` 993; enter its password in the portal). Without it, the enquiry mailbox (Mail settings) is used.
- **Passwords:** a login created by an admin works straight away (no forced change); everyone can change their password under My account. **Reset link** on Clients & engineers / Team emails a one-time link (48 h) to `reset.html`; if email is not set up the admin gets the link to share. "Forgot password?" on the login page does the same for anyone with an email on their account.
- **Super admins:** the account from the environment is the owner. A super admin can **Make super admin** on any admin (e.g. Rashmi) and remove it again; super admins manage everyone except the owner account.

## Media manager

Admins open **Media** in the portal to replace any website photo, client logo, the logo, or the brochure PDF with a higher-resolution file. Replacements are stored in `data/media/` and served instead of the originals (restore any time). The **brochure designer** (`/brochure/`) always uses the current images — print it to PDF and upload it on the Media page.

## Run locally

```bash
npm install
cp .env.example .env   # set ADMIN_EMAIL / ADMIN_PASSWORD
npm start              # http://localhost:5510
```

Without a database setting, data is stored in `data/db.json` (set `DATA_DIR` to move it). For MySQL (e.g. a cPanel database) set `MYSQL_HOST`, `MYSQL_DATABASE`, `MYSQL_USER`, `MYSQL_PASSWORD`; for Postgres set `DATABASE_URL`.

## Brochure

`brochure/brochure.html` is the source of the company profile. Rebuild the PDF (needs Edge or Chrome installed):

```bash
npm run brochure       # -> assets/Motamax-Company-Profile.pdf
```

## Deploy on cPanel (GoDaddy) — Python

The same site and portal also run as a Python/Flask app (`pyserver/`, `passenger_wsgi.py`) for hosts that offer **Setup Python App** but not Node.js:

1. cPanel → **Setup Python App** → Python 3.11, application root e.g. `motamax_app`, URL = the domain root, startup file `passenger_wsgi.py`, entry point `application`.
2. Upload and extract the repository into the application root, then **Run Pip Install** (`requirements.txt`).
3. Environment variables: `ADMIN_NAME`, `ADMIN_USERNAME`, `ADMIN_PASSWORD` (first admin, created if missing) and `FORCE_HTTPS=1`. Data, uploads and the session secret are kept in `data/` inside the application root.
4. Restart the app. Let's Encrypt renewals keep working: `/.well-known/acme-challenge/` is served from `~/public_html`.

## Deploy (Render)

`render.yaml` defines the Node web service. In Render set `ADMIN_NAME`, `ADMIN_USERNAME` (or `ADMIN_EMAIL`) and `ADMIN_PASSWORD`: that admin is created at start-up if missing (never overwritten). `SESSION_SECRET` is generated automatically.

The admin named in the environment (`ADMIN_USERNAME`) is the **super admin**: only they can create/suspend/delete admins and delete any user, and no one can suspend, demote or delete the super admin. Regular admins manage tele-callers and field engineers.

Admins manage the team under **Team**: create users (username and/or email), edit, reset passwords, and **suspend / reactivate** (suspended users are signed out immediately; their open enquiries can be returned to the pool).
