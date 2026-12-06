# What yota costs to run

yota has no per-user fee, but you still pay your cloud provider for requests, storage and bandwidth. This page estimates the monthly bill for each [setup](deploying.md) at three sizes, and shows where the money goes so you can redo the maths with your own numbers.

The estimates use list prices as of December 2026: AWS in US East (N. Virginia), and Cloudflare's published Workers and R2 pricing, before tax. Prices change, so check the providers' pages before you decide. Time-limited free trials are left out. Free allowances that renew every month are included.

## The assumptions

| | 10,000 MAU | 100,000 MAU | 1,000,000 MAU |
| --- | --- | --- | --- |
| Update checks (3 app launches per user per day) | 0.9 million | 9 million | 90 million |
| Update downloads (4 Updates a month, each downloaded once per device) | 40,000 | 400,000 | 4 million |
| Asset traffic (4 MB per download: a bundle and a few images, about 3 files) | 160 GB | 1.6 TB | 16 TB |
| Store reads (one per check, one per Manifest, one per Asset file) | 1.06 million | 10.6 million | 106 million |

MAU is monthly active users. Your own numbers can differ a lot, especially Update size and how often you publish, so treat these as a starting point. **Asset traffic is what usually decides the bill**: it's Update size × downloads per month. A 4 MB Update downloaded by 1 million devices is 4 TB.

## The estimates

Monthly, in US dollars, rounded:

| Setup | 10k MAU | 100k MAU | 1M MAU |
| --- | --- | --- | --- |
| Lambda + S3, signed URLs (the template's default) | $7 | $150 | $1,580 |
| Lambda + S3 + CloudFront, public delivery, pay-as-you-go | $1 | $65 | $1,420 |
| Worker + R2, proxied | $0 (free plan) to $5 | $5 | $70 |
| Node + local disk | the VM | the VM + 1.6 TB of transfer | the VM + 16 TB of transfer |
| Node + S3, signed URLs | the VM + $6 | the VM + $140 | the VM + $1,450 |
| Node + R2, signed URLs | the VM | the VM + under $1 | the VM + $35 |

At 10,000 MAU every setup is cheap. Past that, **egress is the line that grows.** Setups where devices download Assets from S3 at internet egress prices end up costing about 20 times more than the R2 setups.

## Where the money goes

### Lambda + S3

| Line | Price | 10k | 100k | 1M |
| --- | --- | --- | --- | --- |
| Lambda requests (checks only; Assets go to S3) | $0.20 per million, first 1 million free | $0 | $1.60 | $17.80 |
| Lambda compute (Arm, 512 MB, assuming 50 ms per check) | $0.0000133334 per GB-second, first 400,000 free | $0 | $0 | $24.70 |
| API Gateway HTTP API | $1.00 per million | $0.90 | $9.00 | $90.00 |
| S3 GET requests | $0.0004 per 1,000 | $0.40 | $4.20 | $42.40 |
| **S3 egress to the internet** | $0.09/GB for the first 10 TB, then $0.085; first 100 GB a month free | $5.40 | $135 | $1,400 |
| Storage | $0.023 per GB-month | cents | cents | cents |

Manifest responses add a little more egress, a few dollars a month at 1M MAU. A Function URL instead of the HTTP API removes the API Gateway line. The Lambda Host takes both.

**Putting CloudFront in front.** With `YOTA_ASSET_DELIVERY=public` and `YOTA_ASSET_BASE_URL` pointing at a CloudFront distribution in front of the bucket, Assets leave through CloudFront instead of S3. Transfer from S3 to CloudFront is free.

- **Pay-as-you-go** includes 1 TB and 10 million requests a month free, then $0.085/GB (and $0.01 per 10,000 HTTPS requests). Up to about 1 TB of Asset traffic a month, roughly 250,000 downloads of a 4 MB Update, it makes Asset delivery free. Past that, it's only a little cheaper per GB than S3.
- **Flat-rate plans** change the picture at scale. At the time of writing, Pro is $15 a month for 10 million requests and 50 TB, and Business is $200 for 125 million requests and 50 TB. Read their terms first. If they fit, the 100k and 1M estimates drop to roughly $30 and $370.

### Worker + R2

| Line | Price | 10k | 100k | 1M |
| --- | --- | --- | --- | --- |
| Workers plan | Free: 100,000 requests a day, 10 ms CPU each. Paid: $5 a month | $0–5 | $5 | $5 |
| Worker requests (checks and proxied Assets) | Paid plan: 10 million included, then $0.30 per million | $0 | $0.06 | $27.60 |
| Worker CPU (assuming 2 ms per request) | 30 million CPU-ms included, then $0.02 per million | $0 | $0 | $3.50 |
| R2 reads (Class B) | $0.36 per million, first 10 million free | $0 | $0.20 | $34.60 |
| R2 writes and lists (Class A, publishing only) | $4.50 per million, first 1 million free | $0 | $0 | $0 |
| **R2 egress** | free | $0 | $0 | $0 |
| Storage | $0.015 per GB-month, first 10 GB free | $0 | $0 | $0 |

At 10,000 MAU the load is about 34,000 requests a day, which fits Workers' free plan. Signing a Manifest takes a few milliseconds of CPU at most, but measure it in your own account before relying on the 10 ms limit. With `public` delivery through a custom domain on the bucket, Asset requests skip the Worker and the request line shrinks. R2 still counts them as reads.

### Node + local disk

The bill is the VM, and every Asset byte leaves through it. Check two numbers with your provider: how much transfer the VM includes each month, and the price per GB beyond it. Many VPS hosts include several terabytes. Cloud providers' internet egress often costs $0.05–0.09/GB, which at 16 TB is $800–1,400.

The request load is light. 90 million checks a month averages about 35 per second, which one small VM handles. Size it for your launch-time peaks, which are higher. Asset responses are immutable and cacheable, so a CDN in front of the VM can take most of the transfer off it.

### Node + S3 or R2

The VM, plus the Store's lines from above. With S3 and signed URLs, devices download from S3, so S3's egress applies: the same $5, $135 and $1,400 as Lambda + S3, plus GET requests. With R2 and signed URLs, egress is free and only reads cost money: $0, $0.20 and $34.60.

## Rules of thumb

- **Under about 100 GB of Asset traffic a month** (roughly 25,000 downloads of a 4 MB Update), every setup costs a few dollars. Pick the one you find easiest to run.
- **On AWS, past a few hundred GB a month**, put CloudFront in front of the bucket and use `public` delivery. It's free up to 1 TB a month, and look at its flat-rate plans beyond that.
- **For the lowest bill at any size,** keep Updates in R2: its egress is free. Serve them from a Worker, or from any Host through R2's S3 API.
- **Smaller Updates are cheaper Updates.** Each device downloads every changed Asset, so a bundle that's twice as big costs twice as much to ship.

## Redo the maths

With your own numbers:

- **Update checks** = MAU × launches per day × 30
- **Downloads** = MAU × Updates per month (devices that don't launch don't download)
- **Asset traffic** = downloads × Update size
- **Store reads** ≈ checks + downloads × (1 + files per Update)

Then price each line with the tables above.
