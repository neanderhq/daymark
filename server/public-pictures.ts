type Pictures = { username: string | null; image: string | null; workspaceLogo: string | null };

/** Before this mark the app promised that a photo was private to its owner. Only a photo chosen since then is shown to guests. */
export const guestPhotoMark = "&guests=1";
export const guestsSeePhoto = (image?: string | null) => Boolean(image?.endsWith(guestPhotoMark));

const version = (address: string) => new URL(address, "http://picture.invalid").searchParams.get("v") ?? "";

/** What guests see of a host. Without a public name there is no address to fetch a picture from. */
export function publicPictures({ username, image, workspaceLogo }: Pictures) {
  const address = (kind: string, from: string) => `/api/public/hosts/${username}/${kind}?v=${version(from)}`;
  return {
    photo: username && image && guestsSeePhoto(image) ? address("photo", image) : null,
    logo: username && workspaceLogo ? address("logo", workspaceLogo) : null,
  };
}
