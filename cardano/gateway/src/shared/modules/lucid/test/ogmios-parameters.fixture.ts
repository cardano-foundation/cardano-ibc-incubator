export const parameters = {
  version: { major: 11, minor: 0 },
  minFeeCoefficient: 44, minFeeConstant: 155381,
  maxTransactionSize: { bytes: 20_000 }, maxValueSize: { bytes: 5_000 },
  stakeCredentialDeposit: 1, stakePoolDeposit: 2, delegateRepresentativeDeposit: 3, governanceActionDeposit: 4,
  scriptExecutionPrices: { memory: '1/100', cpu: '1/1000' },
  maxExecutionUnitsPerTransaction: { memory: 100, cpu: 200 },
  collateralPercentage: 150, maxCollateralInputs: 3,
  minFeeReferenceScripts: { base: 15, range: 25_600, multiplier: 1.2 },
  utxoCostPerByte: 4310, plutusCostModels: { 'plutus:v3': [1] },
};
