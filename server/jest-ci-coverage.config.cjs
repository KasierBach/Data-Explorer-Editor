const { resolve } = require('node:path');
const { jest: unit } = require('./package.json');
const integration = require('./jest-e2e.json');

const {
  collectCoverageFrom,
  coverageDirectory,
  coverageReporters,
  coverageThreshold,
  rootDir,
  ...unitProject
} = unit;

module.exports = {
  rootDir: '.',
  collectCoverageFrom: [
    ...collectCoverageFrom.map((pattern) => 'src/' + pattern),
    '!src/**/*.spec.ts',
  ],
  coverageDirectory: resolve(__dirname, rootDir, coverageDirectory),
  coverageReporters,
  coverageThreshold,
  projects: [
    { ...unitProject, displayName: 'unit', rootDir: __dirname, roots: [resolve(__dirname, rootDir)] },
    {
      ...integration,
      displayName: 'pipelines',
      rootDir: '<rootDir>',
      testRegex: '/test/(pipelines-(metadata|worker)\\.e2e-spec|pipelines-postgres\\.pl08-spec)\\.ts$',
    },
  ],
};
