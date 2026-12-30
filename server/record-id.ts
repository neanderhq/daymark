/** A record's ID in an address. The sample records have readable IDs, all others are random. */
export const isRecordId = (value: string) => /^[a-z0-9-]{1,64}$/i.test(value);

/** The secret end of a one-time link: 32 characters, or 48 in the sample data. */
export const bookingLinkTokenPattern = /^[A-Za-z0-9_-]{32,48}$/;
