begin;
drop function public.read_order_feedback(integer);
drop function public.submit_order_feedback(uuid,text,integer,text);
drop function public.claim_order_feedback_prompt(uuid,uuid,text);
drop function public.list_eligible_order_feedback(uuid);
-- Keep protected receipts and visit limits for a future rollout.
revoke all on public.order_feedback, public.order_feedback_prompts from service_role;
notify pgrst, 'reload schema';
commit;
