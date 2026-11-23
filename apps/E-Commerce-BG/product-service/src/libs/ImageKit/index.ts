import ImageKit from "imagekit";

const isPlaceholderCredential = (value: string) =>
  /(?:demo|fake|placeholder|sandbox|example|change[-_ ]?me)/i.test(value);

let imagekitClient: ImageKit | null = null;

export const getImageKitClient = () => {
  const publicKey = process.env.IMAGEKIT_PUBLIC_KEY?.trim();
  const privateKey = process.env.IMAGEKIT_PRIVATE_KEY?.trim();
  const urlEndpoint = process.env.IMAGEKIT_URL_ENDPOINT?.trim();
  if (
    !publicKey ||
    !privateKey ||
    !urlEndpoint ||
    [publicKey, privateKey, urlEndpoint].some(isPlaceholderCredential)
  ) {
    return null;
  }

  imagekitClient ??= new ImageKit({ publicKey, privateKey, urlEndpoint });
  return imagekitClient;
};
