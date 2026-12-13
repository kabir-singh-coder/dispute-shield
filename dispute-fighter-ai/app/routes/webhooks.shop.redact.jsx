import db from "../db.server";
import { authenticate } from "../shopify.server";

export const action = async ({ request }) => {
  const { shop, topic } = await authenticate.webhook(request);

  if (shop) {
    await db.dispute.deleteMany({ where: { shop } });
    await db.session.deleteMany({ where: { shop } });
    console.log(`Deleted app data for ${shop} after ${topic} webhook.`);
  }

  return new Response(null, { status: 200 });
};
