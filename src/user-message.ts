/**
 * User-facing error messages (issue #669).
 *
 * `GuardBlockedError` and the other SDK errors carry precise technical text for
 * developers. An agent's end user needs the opposite: one short sentence and
 * one next step, with no addresses, hashes, stack traces or internal details.
 * `toUserMessage(error)` maps every exported error class and every guard reason
 * to that pair, and keeps the original message in `originalMessage` for logs
 * and support.
 *
 * The function is pure and total: it never throws and unknown values fall back
 * to a generic sentence that does not leak internals. Reason text uses the same
 * mapping as `explainReason()` (`reasonMessagesEn`).
 */
import {
  AdapterConfigError,
  AdapterMappingError,
  AuthRefreshError,
  BroadcastError,
  ContractResponseError,
  FeeCapExceededError,
  GuardError,
  GuardUndeterminedError,
  InvalidFeeCeilingError,
  InvalidInputError,
  PolicyDecodeError,
  PolicyEncodeError,
  PolicyFileReadError,
  PolicyFileTooLargeError,
  PolicyValidationError,
  RateLimitedError,
  SignerTimeoutError,
  SigningError,
  SimulationError,
} from "./errors.ts";
import {
  HeartbeatBlockedError,
  HeartbeatDryRunError,
  HeartbeatIntervalError,
} from "./heartbeat.ts";
import { InvokeRetryError, RpcTimeoutError } from "./invoke.ts";
import { GuardBlockedError } from "./reasons.ts";
import { reasonMessagesEn } from "./reasons.ts";
import { isGuardReason } from "./reasons.ts";
import { ConcurrentTelemetryStreamError } from "./telemetry.ts";

/** A short user-facing sentence plus one next step. */
export interface UserMessage {
  /** Short sentence that describes the problem without internals. */
  message: string;
  /** One next step the user can take. */
  nextStep: string;
  /** The original technical message, kept for logs or support. */
  originalMessage: string;
}

const GENERIC: Omit<UserMessage, "originalMessage"> = {
  message: "Something went wrong.",
  nextStep: "Try again. If it still fails, contact support.",
};

const REASON_FALLBACK: Omit<UserMessage, "originalMessage"> = {
  message: "The guard stopped this action.",
  nextStep: "Review the guard policy or contact an administrator.",
};

/** Return the user-facing pair for a guard reason, or `null` when unknown. */
function forReason(reason: string | null | undefined): Omit<UserMessage, "originalMessage"> | null {
  if (typeof reason !== "string" || !isGuardReason(reason)) return null;
  const text = reasonMessagesEn[reason];
  return { message: text.body, nextStep: text.remediation };
}

/**
 * Turn any error into a short sentence and one next step for an agent user.
 *
 * The returned `message` and `nextStep` never include addresses, hashes or
 * stack traces. `originalMessage` keeps the technical text for logs and
 * support. An unknown error yields a generic sentence.
 */
export function toUserMessage(error: unknown): UserMessage {
  const originalMessage =
    error instanceof Error && error.message.length > 0 ? error.message : GENERIC.message;

  const pair = pairFor(error) ?? GENERIC;
  return { ...pair, originalMessage };
}

function pairFor(error: unknown): Omit<UserMessage, "originalMessage"> | null {
  if (error instanceof GuardBlockedError) {
    return forReason(error.reason) ?? REASON_FALLBACK;
  }
  if (error instanceof HeartbeatBlockedError) {
    return (
      forReason(error.reason) ?? {
        message: "The guard refused the heartbeat.",
        nextStep: "Check the account state or ask an administrator to unfreeze it.",
      }
    );
  }
  if (error instanceof HeartbeatDryRunError) {
    return (
      forReason(error.reason) ?? {
        message: "The heartbeat was only checked and not sent.",
        nextStep: "Turn off test mode so the heartbeat can reach the guard.",
      }
    );
  }
  if (error instanceof GuardUndeterminedError) {
    return {
      message: "The guard could not check this action, so it was stopped.",
      nextStep: "Try again when the network is available.",
    };
  }
  if (error instanceof RateLimitedError) {
    return {
      message: "The network is busy and asked the service to slow down.",
      nextStep: "Wait a moment and try again.",
    };
  }
  if (error instanceof SimulationError) {
    return {
      message: "The service could not check this action before running it.",
      nextStep: "Try again in a moment.",
    };
  }
  if (error instanceof SignerTimeoutError) {
    return {
      message: "The signer took too long to approve this action.",
      nextStep: "Try again, or check that the signer service is running.",
    };
  }
  if (error instanceof AuthRefreshError) {
    return {
      message: "The approval expired before the action could finish.",
      nextStep: "Try again so a fresh approval can be created.",
    };
  }
  if (error instanceof SigningError) {
    return {
      message: "This action could not be approved.",
      nextStep: "Check the signer setup and try again.",
    };
  }
  if (error instanceof BroadcastError) {
    return {
      message: "The transaction was sent, but the network did not accept it.",
      nextStep: "Check the transaction status before trying again.",
    };
  }
  if (error instanceof FeeCapExceededError) {
    return {
      message: "The network fee would be higher than the allowed limit.",
      nextStep: "Raise the fee limit if you accept the cost, or try again later.",
    };
  }
  if (error instanceof ContractResponseError) {
    return {
      message: "The service received an unexpected answer.",
      nextStep: "Try again later, or contact support.",
    };
  }
  if (error instanceof PolicyDecodeError) {
    return {
      message: "The guard policy could not be read.",
      nextStep: "Ask an administrator to check the policy.",
    };
  }
  if (error instanceof PolicyEncodeError) {
    return {
      message: "The policy draft has details that are not valid.",
      nextStep: "Fix the listed policy fields and try again.",
    };
  }
  if (error instanceof PolicyFileTooLargeError) {
    return {
      message: "The policy file is too large to load.",
      nextStep: "Use a smaller policy file, or raise the size limit.",
    };
  }
  if (error instanceof PolicyFileReadError) {
    return {
      message: "The policy file could not be read.",
      nextStep: "Check that the file exists and can be read.",
    };
  }
  if (error instanceof PolicyValidationError) {
    return {
      message: "The guard policy has errors and was not accepted.",
      nextStep: "Ask an administrator to fix the policy.",
    };
  }
  if (error instanceof AdapterConfigError) {
    return {
      message: "The integration is not configured correctly.",
      nextStep: "Check the integration settings and try again.",
    };
  }
  if (error instanceof AdapterMappingError) {
    return {
      message: "The action could not be prepared for the guard.",
      nextStep: "Check the integration that turns actions into contract calls.",
    };
  }
  if (error instanceof InvalidFeeCeilingError) {
    return {
      message: "The fee limit must be zero or a positive whole number.",
      nextStep: "Set a valid fee limit and try again.",
    };
  }
  if (error instanceof InvalidInputError) {
    return {
      message: "Some of the requested details are not valid.",
      nextStep: "Check the values you provided and try again.",
    };
  }
  if (error instanceof RpcTimeoutError) {
    return {
      message: "The request to the network took too long.",
      nextStep: "Try again in a moment.",
    };
  }
  if (error instanceof InvokeRetryError) {
    return {
      message: "The action failed after several tries.",
      nextStep: "Check the transaction status before trying again.",
    };
  }
  if (error instanceof HeartbeatIntervalError) {
    return {
      message: "The heartbeat interval is set too long.",
      nextStep: "Set a shorter heartbeat interval.",
    };
  }
  if (error instanceof ConcurrentTelemetryStreamError) {
    return {
      message: "A telemetry stream is already running.",
      nextStep: "Wait for the current stream to finish or use a separate listener.",
    };
  }
  if (error instanceof GuardError) {
    return {
      message: "The guard reported an error.",
      nextStep: "Try again, or contact support.",
    };
  }
  return null;
}
