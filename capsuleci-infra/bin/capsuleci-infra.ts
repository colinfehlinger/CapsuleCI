#!/usr/bin/env node
import * as cdk from 'aws-cdk-lib';
import { CapsuleCiCoreStack } from '../lib/capsuleci-core-stack';

const app = new cdk.App();

// Determine environment (default to dev)
const environment = app.node.tryGetContext("env") || "dev";

// Create the stack name
const stackName = `CapsuleCiCoreStack-${environment}`;

// Deploy stack
new CapsuleCiCoreStack(app, stackName, {
  envName: environment,
});
