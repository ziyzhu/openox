# StepFun and Step Plan

## Official destinations

- Website: [StepFun](https://www.stepfun.com/)
- Developer platform: [StepFun Open Platform](https://platform.stepfun.com/)
- Step Plan documentation: [Step Plan overview](https://platform.stepfun.com/docs/zh/step-plan/overview)
- Account management: StepFun Open Platform API keys or a Step Plan subscription. Current deep links belong in the provider source.

## Ox account placement

Ox presents StepFun API and StepFun Step Plan only in China. Both use a Step API key, but Step Plan calls go through the `/step_plan/v1` path and draw from the subscription's Credit quota, isolated from pay-as-you-go balance. Keep them as separate providers with separate credentials.

## Runtime sources

- Definition, presentation, and model discovery: [providers.json](../providers.json)
