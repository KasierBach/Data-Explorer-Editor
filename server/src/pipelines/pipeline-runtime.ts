export function pipelineIntakePaused() {
  return process.env.PIPELINE_INTAKE_PAUSED === '1';
}
