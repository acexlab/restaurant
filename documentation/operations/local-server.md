# Billing without the internet

Kerala restaurants lose the internet (and power) often. Billing has two layers of protection.

## 1. Offline queue in the POS (works with the cloud setup)

The POS screen (Restaurant Admin → POS & Billing) keeps a copy of the menu in the browser
(IndexedDB). When the connection drops it switches to **offline billing**:

- the cashier picks items from the saved menu, sets a discount and the payment method, and saves a paid bill;
- the bill waits in the browser's queue ("N bills waiting to sync");
- when the connection comes back the queue is sent oldest first to `POST /api/v1/pos/offline-sales`.
  Each bill has its own idempotency key, so a resend never makes a second bill;
- the server prices the bill again from the live menu. If a price changed while offline, the bill is
  created with the money taken and the balance is shown to the cashier to collect; it is also audited;
- a bill the server refuses (for example an item that was deleted) stays in the queue, marked in red.

Limits: the POS tab must already be open when the internet drops (a page reload needs the server).
Offline bills get their GST invoice number when they sync. Add-ons, table bills and the kitchen
display are not available offline. Cashier: "Bill offline" also lets you switch on purpose.

## 2. Local server mode (everything keeps working)

Run the whole system on a small computer inside the restaurant. Tablets, the POS and the kitchen
screen talk to it over the restaurant Wi-Fi, so an internet outage changes nothing for billing,
orders or the kitchen. This box is then the system of record for that restaurant.

### Hardware

| Part | Suggestion |
|---|---|
| Computer | Mini PC with an Intel N100 (or better), 8–16 GB RAM, 256 GB SSD. A used office desktop also works. A Raspberry Pi 5 (8 GB) with an SSD works for one outlet. |
| Backup power | Line-interactive UPS, 600–1000 VA, for the mini PC, the Wi-Fi router and the receipt printer (30–60 minutes). If the restaurant has an inverter, put these on it as well. Set the PC's BIOS to "power on after AC loss". |
| Network | A router with a wired port for the mini PC and a fixed (reserved) IP address for it, e.g. `192.168.1.10`. |
| Backup disk | A USB drive for nightly database backups. |

### Install (Ubuntu Server 24.04 LTS)

```bash
# Node 22, pnpm and Docker
curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - && sudo apt install -y nodejs docker.io docker-compose-v2
sudo corepack enable && sudo usermod -aG docker $USER   # log out and in again

git clone <your copy of this repository> xeva && cd xeva
pnpm install
cp backend/api/.env.example backend/api/.env    # set a long random JWT_SECRET
pnpm db:up && pnpm --filter @xeva/contracts build && pnpm db:migrate
pnpm build
```

Run the API and the admin as services so they start after a power cut
(`/etc/systemd/system/xeva-api.service`; make a second one for the admin with
`ExecStart=/usr/bin/pnpm --filter @xeva/restaurant-admin start` and
`Environment=XEVA_API_URL=http://127.0.0.1:4000`):

```ini
[Unit]
Description=Xeva API
After=network-online.target docker.service

[Service]
WorkingDirectory=/home/xeva/xeva
ExecStart=/usr/bin/pnpm --filter @xeva/api start
# The admin and customer apps proxy to the API from this machine: count each customer separately.
Environment=TRUST_PROXY=loopback
Restart=always
User=xeva

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now xeva-api xeva-admin
```

The Postgres container restarts by itself (`docker update --restart unless-stopped xeva-postgres`).
Staff open `http://192.168.1.10:3001` on the POS and tablets.

### Backups

```bash
# crontab -e : every night at 2am, keep 30 days on the USB drive
0 2 * * * docker exec xeva-postgres pg_dump -U xeva_owner -Fc xeva > /mnt/usb/xeva-$(date +\%F).dump && find /mnt/usb -name 'xeva-*.dump' -mtime +30 -delete
```

Copy a dump off-site (Google Drive, another computer) once a week, and try a restore
(`pg_restore -d xeva_test …`) once a month.

### What still needs the internet

- Swiggy and Zomato webhooks need a public HTTPS address. Keep using the partner tablets in an
  outage and enter missed orders with **Delivery → manual entry**.
- Customer QR ordering from customers' own phones on mobile data needs public access to the box
  (a tunnel or the cloud deployment). On the restaurant Wi-Fi it works locally.
- Online UPI collection by the customer's app works as usual; the cashier records it at the POS.

Not built: two-way sync between a local server and the cloud deployment. Pick one system of record
per restaurant.
