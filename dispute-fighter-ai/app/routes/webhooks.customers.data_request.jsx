import { authenticate } from "../shopify.server";

export const action = async ({ request }) => {
  const { shop, topic } = await authenticate.webhook(request);

  if (shop) {
    console.log(`Acknowledged ${topic} webhook for ${shop}.`);
  }

  return new Response(null, { status: 200 });
};
