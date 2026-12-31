# Neander Meeting Booking · A Calendly clone you can customize

Give each meeting its own booking link. A client picks an open time and gets a private receipt they can use to reschedule or cancel. You manage the bookings in a private dashboard.

[Try a sample booking](https://neander.ai/templates/calendly-clone#demo) · [Use Neander Meeting Booking in Neander](https://app.neander.ai/starter-templates/calendly)

The demo runs in your browser. You can book a time, move it and see the original slot open up again without sending an email.

![A guest chooses a date and time for a 30-minute call in Neander Meeting Booking.](docs/screenshots/daymark-guest-calendar.png)

## Get your own booking link

1. Open [Neander Meeting Booking](https://app.neander.ai/starter-templates/calendly), sign in to Neander and choose **Use this Template**. Neander sets up the app for you.
2. Once the app is live, create a host account. You get an event type with weekday hours. Set the meeting length and the hours guests can book, then open it for booking.
3. Open your public link in a private window. Book a test call and check the time in your dashboard before sharing the link.

Of 32 launches from December 1 to 21, 2026, [18 went live in under 10 minutes](https://neander.ai/templates/calendly-clone#timing), two took longer and 12 failed. Allow extra time to set up your host profile and test your link.

[Neander’s free plan](https://neander.ai/pricing) includes monthly AI credits to customize Neander Meeting Booking and lets you deploy one app for free. To change the design, describe what you want in your project. Preview the result and choose **Publish** to update your live app.

## What hosts and guests can do

- Create event types, one-off links and meeting polls. An event type can ask guests to confirm their email address with a code. Each host has a private contact list and can upload a profile photo in Settings.
- Set availability, add buffers between calls and cap how many meetings guests can book.
- Send confirmation and change emails. Neander Meeting Booking reminds guests a day and an hour before the meeting, or at up to three times you choose for each event type. A reminder whose time has passed when the guest books is left out.
- Let guests bring up to five others to an event type, if you turn it on. Guests confirm their own address with a code first, and the others only get the emails about that meeting.
- Download a calendar file from the receipt. Google Calendar sync requires a separate OAuth setup.

<details>
<summary>See the host dashboard and guest receipt</summary>

![The host sees three event types with their length, place and status.](docs/screenshots/daymark-host-booking-pages.png)

![The guest receipt shows a rescheduled appointment and controls for changing the booking.](docs/screenshots/daymark-guest-receipt.png)

</details>

## How deployment works

Neander is the only supported deployment target. It reads `.neander/compose.yaml` and provisions the database, managed sign-in, private file storage, email and scheduled reminders. You don’t need to create cloud resources or supply provider credentials for these services.

Each project has its own bindings. Preview and published data stay separate. The reminder function runs in both environments. An update to the starter leaves your existing project intact.

## Source and verification

Neander Meeting Booking uses Next.js, React, TypeScript, PostgreSQL and Drizzle. Use the Node and pnpm versions pinned in `mise.toml`. Start with the [development guide](docs/development.md), [test instructions](docs/testing.md) and [auth and provider coverage](docs/native-service-test-mapping.md).

Use local emulators and disposable databases for verification only. Never run seeds or tests against a customer database. The repository includes versioned migrations and fictional sample data. The SQL seed creates no login credentials. Whoever publishes the app sets up its workspace with a link from their email and invites everybody else.

`.neander/template.yaml` defines the catalog metadata, sample data initialization and verification commands. Neander’s publisher verifies a pinned Git commit and registers the tested images. Source changes go through review and publication. To update an existing app, publish it again from its project.

## License and security

Neander Meeting Booking uses the [MIT license](LICENSE). Existing third-party attribution still applies. See [SECURITY.md](SECURITY.md) for vulnerability reporting and security checks.
