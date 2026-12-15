import { SESv2Client, SendEmailCommand } from "@aws-sdk/client-sesv2";

import { providerEndpoint } from "./provider-endpoints";

export async function sendPollVoteCode(email: string, code: string) {
  const endpoint = providerEndpoint("", "/ses");
  const client = new SESv2Client({ region: process.env.AWS_REGION, maxAttempts: 1, ...(endpoint ? { endpoint } : {}) });
  try {
    await client.send(new SendEmailCommand({
      FromEmailAddress: process.env.NEANDER_EMAIL_FROM,
      ConfigurationSetName: process.env.AWS_SES_CONFIGURATION_SET,
      Destination: { ToAddresses: [email] },
      Content: { Simple: {
        Subject: { Data: "Confirm your Daymark poll vote", Charset: "UTF-8" },
        Body: { Text: {
          Data: `Enter this code on the poll page to record your vote:\n\n${code}\n\nThe code expires in 15 minutes. If you did not request it, ignore this email.`,
          Charset: "UTF-8",
        } },
      } },
    }));
  } catch {
    // Keep provider acceptance and mailbox details private. The request limit also applies after failures.
  } finally {
    client.destroy();
  }
}
