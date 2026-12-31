const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** @param {string} value */
function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => entities[character]);
}

/**
 * The meeting time as its reader's clock shows it, with the name of that time.
 * @param {Date} start
 * @param {Date | null} end
 * @param {string} timezone
 */
export function meetingTime(start, end, timezone) {
  const day = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone, weekday: "short", month: "short", day: "numeric", year: "numeric",
  });
  const clock = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hour: "numeric", minute: "2-digit" });
  const zone = new Intl.DateTimeFormat("en-US", { timeZone: timezone, timeZoneName: "longGeneric" })
    .formatToParts(start).find(({ type }) => type === "timeZoneName")?.value;
  const finish = !end ? "" : " – " + (day.format(end) === day.format(start) ? "" : day.format(end) + ", ") + clock.format(end);
  const name = zone && zone !== timezone && !/^GMT/.test(zone) ? `${zone}, ${timezone}` : timezone;
  return `${day.format(start)}, ${clock.format(start)}${finish} (${name})`;
}

/**
 * @typedef {{
 *   heading: string, title: string, rows: { label: string, value: string }[],
 *   code?: string, note?: string, action: { label: string, url: string } | null
 * }} EmailMessage
 */

/** @param {EmailMessage} message */
export function emailText({ heading, title, rows, note, action }) {
  return [
    `${heading}. ${title}`,
    ...rows.map(({ label, value }) => `${label}${/[?:.!]$/.test(label) ? "" : ":"} ${value}`),
    ...(note ? [note] : []),
    ...(action ? [`${action.label}: ${action.url}`] : []),
  ].join("\n");
}

/** Only the place is made a link. Everything else may be typed by a stranger. @param {string} label @param {string} value */
function rowValue(label, value) {
  const text = escapeHtml(value);
  return label === "Where" && /^https?:\/\/[^\s]+$/i.test(value) ? `<a href="${text}" style="color:#2563eb">${text}</a>` : text.replace(/\r\n|\r|\n/g, "<br>");
}

/** @param {EmailMessage} message */
export function emailHtml({ heading, title, rows, code, note, action }) {
  const actionBlock = action ? `
          <p style="margin:24px 0 16px">
            <a href="${escapeHtml(action.url)}" style="display:inline-block;padding:10px 16px;background:#2563eb;color:#fff;border-radius:8px;font-weight:600;font-size:14px;line-height:20px;text-decoration:none">${escapeHtml(action.label)}</a>
          </p>
          <p style="margin:0;padding-top:14px;border-top:1px solid #e5e5e5;color:#737373;font-size:13px;line-height:1.6">Or copy and paste this link:<br>
            <span style="word-wrap:break-word;overflow-wrap:anywhere;word-break:break-all">${escapeHtml(action.url)}</span>
          </p>` : "";
  const details = rows.map(({ label, value }) => `
            <tr>
              <td valign="top" style="padding:4px 16px 4px 0;color:#737373;font-size:14px;line-height:1.5;min-width:88px">${escapeHtml(label)}</td>
              <td dir="auto" valign="top" style="padding:4px 0;color:#171717;font-size:14px;line-height:1.5;word-wrap:break-word;overflow-wrap:anywhere">${rowValue(label, value)}</td>
            </tr>`).join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(heading)}</title>
  <style>a:focus { outline:3px solid #93b4f8; outline-offset:3px; }</style>
</head>
<body style="margin:0;background:#f5f5f5;color:#171717;font-family:Inter,Arial,Helvetica,sans-serif">
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${escapeHtml(heading)} · ${escapeHtml(title)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f5f5f5">
    <tr><td align="center" style="padding:24px 16px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:576px;background:#fff;border:1px solid #e5e5e5;border-radius:14px">
        <tr><td align="left" style="padding:24px">
          <p style="margin:0 0 24px;color:#171717;font-size:14px;line-height:1.4;font-weight:600">Neander Meeting Booking</p>
          <h1 style="margin:0 0 4px;font-size:24px;line-height:32px;font-weight:600">${escapeHtml(heading)}</h1>
          <p dir="auto" style="margin:0 0 16px;color:#171717;font-size:16px;font-weight:600;line-height:1.5;word-wrap:break-word;overflow-wrap:anywhere">${escapeHtml(title)}</p>${code ? `
          <p style="margin:0;padding:16px;background:#f5f5f5;border-radius:8px;font-size:28px;line-height:36px;font-weight:600;letter-spacing:6px;text-align:center">${escapeHtml(code)}</p>` : ""}${details ? `
          <table role="presentation" cellspacing="0" cellpadding="0">${details}
          </table>` : ""}${note ? `
          <p style="margin:16px 0 0;color:#525252;font-size:14px;line-height:1.6">${escapeHtml(note)}</p>` : ""}${actionBlock}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}
