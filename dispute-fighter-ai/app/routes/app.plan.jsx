import process from "node:process";
import { Form, useLoaderData } from "react-router";
import {
  BILLING_CURRENCY_CODE,
  FREE_PLAN,
  MONTHLY_PLAN_AMOUNT,
  PAID_PLAN,
  USAGE_CAP_AMOUNT,
  USAGE_CHARGE_AMOUNT,
} from "../billing.constants";
import { authenticate } from "../shopify.server";

export const loader = async ({ request }) => {
  const { billing } = await authenticate.admin(request);
  const billingStatus = await billing.check({
    plans: [PAID_PLAN],
    isTest: process.env.NODE_ENV !== "production",
    returnObject: true,
  });

  return {
    activePlan: billingStatus.appSubscriptions[0]?.name ?? FREE_PLAN,
  };
};

export const action = async ({ request }) => {
  const { billing } = await authenticate.admin(request);
  const formData = await request.formData();

  if (formData.get("intent") !== "select-paid") {
    return new Response("Unsupported billing action.", { status: 400 });
  }

  await billing.request({
    plan: PAID_PLAN,
    isTest: process.env.NODE_ENV !== "production",
  });
};

export default function PlanPage() {
  const { activePlan } = useLoaderData();

  return (
    <s-page heading="Plans">
      <s-section heading={`${FREE_PLAN} - $0.00 sample tier`}>
        <s-paragraph>
          The Free Starter plan is available without a subscription or usage
          charges. It is the default when no paid plan is active.
        </s-paragraph>
      </s-section>
      <s-section heading={`${PAID_PLAN} - configurable sample pricing`}>
        <s-paragraph>
          ${MONTHLY_PLAN_AMOUNT.toFixed(2)} {BILLING_CURRENCY_CODE} every 30
          days, plus ${USAGE_CHARGE_AMOUNT.toFixed(2)} {BILLING_CURRENCY_CODE}{" "}
          per dispute processed, capped at ${USAGE_CAP_AMOUNT.toFixed(2)}{" "}
          {BILLING_CURRENCY_CODE} in usage charges per 30-day billing cycle.
        </s-paragraph>
        <s-paragraph>
          These sample prices are configurable in app/billing.constants.js and
          must be reviewed before final publishing. An approved dispute submits
          one usage record only when the paid plan is active; test disputes and
          the Free Starter tier are never charged.
        </s-paragraph>
        <s-paragraph>Current plan: {activePlan}</s-paragraph>
        <Form method="post">
          <input type="hidden" name="intent" value="select-paid" />
          <s-button type="submit" variant="primary">
            Review and select paid plan
          </s-button>
        </Form>
        <s-paragraph>
          No paid subscription is created until you select this plan and
          approve the charge on Shopify&apos;s confirmation page.
        </s-paragraph>
      </s-section>
    </s-page>
  );
}
