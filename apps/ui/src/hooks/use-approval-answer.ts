import { useQueryClient } from "@tanstack/react-query";
import { approvalRequestKey, useRespondToApprovalRequest } from "@/api/hooks/use-approval-requests";
import type { ApprovalRequest } from "@/api/types";
import type { QuestionFlowValues } from "@/components/shared/question-flow";
import { useCurrentUser } from "@/contexts/current-user-context";
import { respondErrorMessage } from "@/lib/approval-format";

/**
 * Sends the answers of an approval form that stands in another page, and returns the request as
 * the server has it now. It is still `pending` when other people must answer too. A refusal
 * throws the text to show in the form.
 */
export function useApprovalAnswer() {
  const respond = useRespondToApprovalRequest();
  const queryClient = useQueryClient();
  const { user } = useCurrentUser();
  return async (id: string, responses: QuestionFlowValues): Promise<ApprovalRequest> => {
    try {
      const result = await respond.mutateAsync({
        id,
        responses,
        // Display hint only, as on the full page: the server records the credential.
        claimedRespondedBy: user?.email ?? user?.name ?? undefined,
      });
      // Swap in the server's view at once: no wait for the next poll.
      queryClient.setQueryData(approvalRequestKey(id, user?.id), result);
      return result.approvalRequest;
    } catch (error) {
      // `fetch` throws a TypeError when nothing answers, with a text for developers.
      if (error instanceof TypeError) throw new Error("Not sent. Try again.");
      throw new Error(respondErrorMessage(error));
    }
  };
}
