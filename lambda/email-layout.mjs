const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

/** @param {string} value */
function escapeHtml(value) {
  return value.replace(/[&<>"']/g, (character) => entities[character]);
}

/**
 * @param {{
 *   heading: string, title: string, starts: string, ends?: string,
 *   action: { label: string, url: string } | null
 * }} message
 */
export function bookingEmailHtml({ heading, title, starts, ends, action }) {
  const detailsStyle = "margin:0 0 10px;color:#263e34;font-size:16px;line-height:1.5";
  const endLine = ends ? `<p style="${detailsStyle}"><strong>Ends:</strong> ${escapeHtml(ends)}</p>` : "";
  const actionBlock = action ? `
    <p style="margin:24px 0 16px">
      <a href="${escapeHtml(action.url)}" style="display:inline-block;padding:12px 18px;background:#174639;color:#fff;border-radius:8px;font-weight:bold;font-size:16px;line-height:22px;text-decoration:underline">${escapeHtml(action.label)}</a>
    </p>
    <p style="margin:0;padding-top:14px;border-top:1px solid #dce6df;color:#445b50;font-size:14px;line-height:1.6">Or copy and paste this link:<br>
      <span style="word-wrap:break-word;overflow-wrap:anywhere;word-break:break-all">${escapeHtml(action.url)}</span>
    </p>` : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(heading)}</title>
  <style>a:focus { outline:3px solid #8d4c06; outline-offset:3px; }</style>
</head>
<body style="margin:0;background:#eef4ef;color:#132e25;font-family:Arial,Helvetica,sans-serif">
  <div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${escapeHtml(heading)} · ${escapeHtml(title)}</div>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#eef4ef">
    <tr><td align="center" style="padding:24px 16px">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:576px;background:#fff;border:1px solid #cddbd1;border-radius:14px">
        <tr><td align="left" style="padding:24px">
          <p style="margin:0 0 24px;color:#174639;font-size:20px;line-height:1.3;font-weight:bold">Neander Meeting Booking</p>
          <h1 style="margin:0 0 10px;font-size:29px;line-height:1.2">${escapeHtml(heading)}</h1>
          <p dir="auto" style="margin:0 0 20px;color:#263e34;font-size:18px;font-weight:bold;line-height:1.4;word-wrap:break-word;overflow-wrap:anywhere">${escapeHtml(title)}</p>
          <p style="${detailsStyle}"><strong>Starts:</strong> ${escapeHtml(starts)}</p>
          ${endLine}
          ${actionBlock}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}
