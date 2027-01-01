# Stratum 2.1.0 for Next.js

This local example uses `@smartmemory/stratum-ui` 2.0.0. It shows the runs list, a selected run and the gates inbox through a shared `DataClientProvider`. Gate decisions go to the configured server and can change real runs. Use a test workspace.

Start the [standalone UI server](../../ui/README.md) on an available local port. Set `STRATUM_API_URL` to its HTTP origin, including the port and no trailing slash. From this folder run `npm install` and `npm run dev -- --hostname 127.0.0.1`. Keep this example local. It has no sign-in.

The API proxy forwards the dashboard requests to the configured server. Replace the injected client to connect another host.
