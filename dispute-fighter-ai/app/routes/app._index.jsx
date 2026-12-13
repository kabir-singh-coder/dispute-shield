/* global BigInt */

import { createHash, randomUUID } from "node:crypto";
import process from "node:process";
import { useEffect, useRef, useState } from "react";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import {
  BILLING_CURRENCY_CODE,
  PAID_PLAN,
  USAGE_CHARGE_AMOUNT,
} from "../billing.constants";
import db from "../db.server";
import { listDisputesForShop } from "../models/dispute.server";
import { authenticate } from "../shopify.server";

function formatDecimal(value, scale) {
  const isNegative = value < 0n;
  const digits = (isNegative ? -value : value)
    .toString()
    .padStart(scale + 1, "0");
  const whole = scale ? digits.slice(0, -scale) : digits;
  const fraction = scale ? digits.slice(-scale).replace(/0+$/, "") : "";

  return `${isNegative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

function summarizeTrackedValue(disputes) {
  const totals = new Map();
  let invalidAmountCount = 0;

  for (const dispute of disputes) {
    const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(dispute.amount.trim());
    if (!match) {
      invalidAmountCount += 1;
      continue;
    }

    const [, sign, whole, fraction = ""] = match;
    const amount = BigInt(`${sign}${whole}${fraction}`);
    const currencyTotal = totals.get(dispute.currency) ?? {
      amount: 0n,
      scale: 0,
    };

    if (fraction.length > currencyTotal.scale) {
      currencyTotal.amount *=
        10n ** BigInt(fraction.length - currencyTotal.scale);
      currencyTotal.scale = fraction.length;
    }

    currencyTotal.amount +=
      amount * 10n ** BigInt(currencyTotal.scale - fraction.length);
    totals.set(dispute.currency, currencyTotal);
  }

  return {
    values: [...totals.entries()].map(([currency, total]) => ({
      currency,
      amount: formatDecimal(total.amount, total.scale),
    })),
    invalidAmountCount,
  };
}

const CREATE_USAGE_RECORD_MUTATION = `#graphql
  mutation CreateDisputeUsageRecord(
    $description: String!
    $price: MoneyInput!
    $subscriptionLineItemId: ID!
    $idempotencyKey: String
  ) {
    appUsageRecordCreate(
      description: $description
      price: $price
      subscriptionLineItemId: $subscriptionLineItemId
      idempotencyKey: $idempotencyKey
    ) {
      userErrors {
        field
        message
      }
      appUsageRecord {
        id
      }
    }
  }
`;

async function createUsageRecord(admin, variables) {
  const response = await admin.graphql(CREATE_USAGE_RECORD_MUTATION, {
    variables,
  });
  const result = await response.json();
  const mutationResult = result.data?.appUsageRecordCreate;

  if (result.errors?.length || mutationResult?.userErrors?.length) {
    const messages = [
      ...(result.errors ?? []),
      ...(mutationResult?.userErrors ?? []),
    ]
      .map(({ message }) => message)
      .filter(Boolean);
    throw new Error(messages.join(" ") || "Shopify rejected the usage record.");
  }

  if (!mutationResult?.appUsageRecord?.id) {
    throw new Error("Shopify did not return the created usage record.");
  }

  return mutationResult.appUsageRecord;
}

export const loader = async ({ request }) => {
  const { session } = await authenticate.admin(request);
  const disputes = await listDisputesForShop(session.shop);

  return {
    disputes,
    trackedValue: summarizeTrackedValue(disputes),
  };
};

export const action = async ({ request }) => {
  const { admin, billing, session } = await authenticate.admin(request);
  const shop = session.shop;
  const formData = await request.formData();
  const intent = formData.get("intent");

  if (intent === "simulate-test") {
    await db.dispute.create({
      data: {
        shop,
        disputeId: `TEST-${randomUUID()}`,
        orderId: null,
        amount: "0.00",
        currency: "USD",
        reason:
          "SAFE TEST DISPUTE - synthetic record; no real order or charge was accessed.",
        status: "test",
        trackingNumber: null,
        carrier: null,
        aiEvidence:
          "Synthetic test draft. No Shopify order or real payment is associated with this record. Review this draft before approving it.",
        isApproved: false,
      },
    });

    return { success: true, intent };
  }

  if (intent === "approve-evidence") {
    const disputeId = formData.get("disputeId");
    const aiEvidence = formData.get("aiEvidence");

    if (
      typeof disputeId !== "string" ||
      !disputeId.trim() ||
      typeof aiEvidence !== "string" ||
      !aiEvidence.trim()
    ) {
      return {
        success: false,
        intent,
        error: "Evidence must not be empty.",
      };
    }

    const savedDisputeId = disputeId.trim();
    const dispute = await db.dispute.findUnique({
      where: {
        shop_disputeId: { shop, disputeId: savedDisputeId },
      },
    });

    if (!dispute) {
      return {
        success: false,
        intent,
        error: "This dispute was not found for the current shop.",
      };
    }

    if (dispute.isApproved) {
      await db.dispute.update({
        where: {
          shop_disputeId: { shop, disputeId: savedDisputeId },
        },
        data: { aiEvidence: aiEvidence.trim() },
      });

      return {
        success: true,
        intent,
        billingOutcome: dispute.usageRecordId
          ? "already-charged"
          : "already-approved",
      };
    }

    const isSyntheticTest =
      dispute.status.toLowerCase() === "test" ||
      savedDisputeId.toUpperCase().startsWith("TEST-");
    let usageRecord = null;
    let billingOutcome = "free";

    if (isSyntheticTest) {
      billingOutcome = "test";
    } else {
      const isTestCharge = process.env.NODE_ENV !== "production";
      const billingStatus = await billing.check({
        plans: [PAID_PLAN],
        isTest: isTestCharge,
        returnObject: true,
      });
      const activeSubscription = billingStatus.appSubscriptions.find(
        (subscription) =>
          subscription.name === PAID_PLAN && subscription.status === "ACTIVE",
      );

      if (activeSubscription) {
        const usageLineItem = activeSubscription.lineItems.find(
          (lineItem) =>
            lineItem.plan?.pricingDetails &&
            "balanceUsed" in lineItem.plan.pricingDetails,
        );

        if (!usageLineItem) {
          return {
            success: false,
            intent,
            error:
              "The paid plan has no active usage line item. The evidence was not approved and no charge was submitted.",
          };
        }

        const idempotencyKey = `approved-evidence-${createHash("sha256")
          .update(`${shop}:${savedDisputeId}`)
          .digest("hex")}`;

        try {
          usageRecord = await createUsageRecord(admin, {
            description: "Approved dispute evidence draft",
            price: {
              amount: USAGE_CHARGE_AMOUNT,
              currencyCode: BILLING_CURRENCY_CODE,
            },
            subscriptionLineItemId: usageLineItem.id,
            idempotencyKey,
          });
        } catch (error) {
          console.error(`Shopify usage billing failed for ${shop}.`, error);
          return {
            success: false,
            intent,
            error: `Shopify did not confirm the $${USAGE_CHARGE_AMOUNT.toFixed(2)} ${BILLING_CURRENCY_CODE} usage record. The evidence was not approved; retrying uses the same idempotency key to avoid duplicate charges.`,
          };
        }

        billingOutcome = "charged";
      }
    }

    const result = await db.dispute.updateMany({
      where: { shop, disputeId: savedDisputeId },
      data: {
        aiEvidence: aiEvidence.trim(),
        isApproved: true,
        ...(usageRecord ? { usageRecordId: usageRecord.id } : {}),
      },
    });

    if (result.count === 0) {
      return {
        success: false,
        intent,
        error: "This dispute was not found for the current shop.",
      };
    }

    return { success: true, intent, billingOutcome };
  }

  return { success: false, error: "Unsupported dashboard action." };
};

export default function Index() {
  const { disputes, trackedValue } = useLoaderData();
  const fetcher = useFetcher();
  const reviewModalRef = useRef(null);
  const [selectedDispute, setSelectedDispute] = useState(null);
  const [draft, setDraft] = useState("");
  const isSubmitting = fetcher.state !== "idle";

  useEffect(() => {
    if (
      fetcher.data?.intent === "approve-evidence" &&
      fetcher.data.success
    ) {
      reviewModalRef.current?.hideOverlay();
      setSelectedDispute(null);
    }
  }, [fetcher.data]);

  const simulateTestDispute = () => {
    fetcher.submit(
      { intent: "simulate-test" },
      { method: "post" },
    );
  };

  const approveEvidence = () => {
    if (!selectedDispute) return;

    fetcher.submit(
      {
        intent: "approve-evidence",
        disputeId: selectedDispute.disputeId,
        aiEvidence: draft,
      },
      { method: "post" },
    );
  };

  return (
    <s-page heading="Dispute Fighter AI">
      <s-button
        slot="primary-action"
        variant="primary"
        disabled={isSubmitting}
        onClick={simulateTestDispute}
      >
        {isSubmitting ? "Working..." : "Simulate Safe Test Dispute"}
      </s-button>

      <s-section heading="Dispute overview">
        <s-box
          padding="base"
          borderWidth="base"
          borderRadius="base"
          background="subdued"
        >
          <s-stack direction="block" gap="small">
            <s-heading>Tracked dispute value (not recovered revenue)</s-heading>
            {trackedValue.values.length ? (
              trackedValue.values.map(({ currency, amount }) => (
                <s-text key={currency}>
                  {currency} {amount}
                </s-text>
              ))
            ) : (
              <s-text>No dispute value is currently tracked.</s-text>
            )}
            {trackedValue.invalidAmountCount > 0 && (
              <s-text tone="caution">
                {trackedValue.invalidAmountCount} amount
                {trackedValue.invalidAmountCount === 1 ? "" : "s"} could not be
                included in the totals.
              </s-text>
            )}
          </s-stack>
        </s-box>
        <s-paragraph>
          Values are grouped by currency and include all disputes for this
          authenticated shop. An approved evidence draft does not mean funds
          have been recovered.
        </s-paragraph>
        {fetcher.data?.intent === "simulate-test" &&
          fetcher.data.success && (
            <s-text tone="success">
              Safe test dispute created for this shop. No order or payment was
              touched.
            </s-text>
          )}
        {fetcher.data?.intent === "approve-evidence" &&
          fetcher.data.success && (
            <s-text tone="success">
              {fetcher.data.billingOutcome === "charged"
                ? `Evidence approved. A $${USAGE_CHARGE_AMOUNT.toFixed(2)} ${BILLING_CURRENCY_CODE} usage record was submitted to Shopify.`
                : fetcher.data.billingOutcome === "already-charged"
                  ? "Evidence updated. This dispute was already metered; no additional usage charge was submitted."
                  : fetcher.data.billingOutcome === "test"
                    ? "Test evidence approved. No usage charge was submitted."
                    : fetcher.data.billingOutcome === "free"
                      ? "Evidence approved on the Free Starter tier. No usage charge was submitted."
                      : "Evidence updated. No additional usage charge was submitted."}
            </s-text>
          )}
      </s-section>

      <s-section heading="Disputes">
        {disputes.length ? (
          <s-table variant="auto">
            <s-table-header-row>
              <s-table-header>Dispute</s-table-header>
              <s-table-header>Order</s-table-header>
              <s-table-header>Amount</s-table-header>
              <s-table-header>Reason</s-table-header>
              <s-table-header>Status</s-table-header>
              <s-table-header>Evidence review</s-table-header>
              <s-table-header>Action</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {disputes.map((dispute) => (
                <s-table-row key={dispute.id}>
                  <s-table-cell>{dispute.disputeId}</s-table-cell>
                  <s-table-cell>{dispute.orderId ?? "Not available"}</s-table-cell>
                  <s-table-cell>
                    {dispute.currency} {dispute.amount}
                  </s-table-cell>
                  <s-table-cell>
                    {dispute.reason ?? "Not provided"}
                  </s-table-cell>
                  <s-table-cell>{dispute.status}</s-table-cell>
                  <s-table-cell>
                    {dispute.isApproved ? "Approved" : "Needs review"}
                  </s-table-cell>
                  <s-table-cell>
                    <s-button
                      commandFor="dispute-evidence-review"
                      command="--show"
                      onClick={() => {
                        setSelectedDispute(dispute);
                        setDraft(dispute.aiEvidence ?? "");
                      }}
                    >
                      {dispute.isApproved ? "Review approved draft" : "Review draft"}
                    </s-button>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        ) : (
          <s-paragraph>
            No disputes are recorded for this shop yet. Use the safe test action
            to preview the review flow.
          </s-paragraph>
        )}
      </s-section>

      <s-modal
        id="dispute-evidence-review"
        ref={reviewModalRef}
        heading="Review chargeback evidence"
        size="large"
      >
        {selectedDispute && (
          <s-stack direction="block" gap="base">
            <s-paragraph>
              Dispute {selectedDispute.disputeId} - {selectedDispute.currency}{" "}
              {selectedDispute.amount}
            </s-paragraph>
            <s-text-area
              key={selectedDispute.disputeId}
              label="Evidence draft"
              details="Edit and verify this draft. Saving approval does not submit evidence to Shopify."
              rows={12}
              value={draft}
              onInput={(event) => setDraft(event.currentTarget.value)}
            ></s-text-area>
            {fetcher.data?.intent === "approve-evidence" &&
              !fetcher.data.success && (
                <s-text tone="critical">{fetcher.data.error}</s-text>
              )}
          </s-stack>
        )}
        <s-button
          slot="primary-action"
          variant="primary"
          disabled={!selectedDispute || !draft.trim() || isSubmitting}
          onClick={approveEvidence}
        >
          {isSubmitting
            ? "Saving..."
            : selectedDispute?.isApproved
              ? "Save approved evidence"
              : "Approve and save evidence"}
        </s-button>
        <s-button
          slot="secondary-actions"
          variant="secondary"
          commandFor="dispute-evidence-review"
          command="--hide"
          onClick={() => setSelectedDispute(null)}
        >
          Cancel
        </s-button>
      </s-modal>
    </s-page>
  );
}

export const headers = (headersArgs) => {
  return boundary.headers(headersArgs);
};
