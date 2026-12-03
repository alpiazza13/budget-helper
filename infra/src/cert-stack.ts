/**
 * `BudgetHelper-Cert` (Stage 9b, owner decision D2): the ACM certificate for `WEB_DOMAIN`, in its own stack so a slow
 * DNS step can't hold up or roll back the app. Validated by DNS without Route 53: the domain's DNS stays at Porkbun
 * (DESIGN §14), so the deploy waits until the owner adds the validation CNAME that CloudFormation's events show
 * ("Content of DNS Record is: …"; DEPLOY "Custom domain"). CloudFront takes certificates from `us-east-1` only, which
 * is the app's region anyway.
 */
import { CfnOutput, Stack, type StackProps } from 'aws-cdk-lib';
import { Certificate, CertificateValidation, type ICertificate } from 'aws-cdk-lib/aws-certificatemanager';
import type { Construct } from 'constructs';

export interface CertStackProps extends StackProps {
  /** `WEB_DOMAIN`, e.g. `budget.example.com`. */
  domain: string;
}

export class CertStack extends Stack {
  readonly certificate: ICertificate;

  constructor(scope: Construct, id: string, props: CertStackProps) {
    super(scope, id, props);
    if (this.region !== 'us-east-1') throw new Error('CloudFront needs its certificate in us-east-1');
    this.certificate = new Certificate(this, 'WebCertificate', {
      domainName: props.domain,
      validation: CertificateValidation.fromDns(),
    });
    new CfnOutput(this, 'CertificateArn', { value: this.certificate.certificateArn });
  }
}
