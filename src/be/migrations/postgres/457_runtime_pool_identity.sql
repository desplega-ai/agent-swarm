-- Workload identity a runtime pool's runtimes run as (k8s: the pod's ServiceAccount).
-- NULL keeps the controller's default, as before.
ALTER TABLE "runtime_pools" ADD COLUMN "identity" text;
