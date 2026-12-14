// Made up sample shipments. None of these companies are real.

export type SampleDoc = { name: string; text: string };
export type Sample = { id: string; title: string; expect: string; docs: SampleDoc[] };

const BOL_CLEAN = `STRAIGHT BILL OF LADING
BOL Number: DH-55120
PO Number: 4500-1187
Ship Date: 12/01/2026

SHIP FROM
Demo Hardware Co.
4100 Commerce St, Dallas, TX 75226

SHIP TO
Edge Site DFW-02 LLC
21000 Data Center Way, Ashburn, VA 20147

Carrier: Lone Star Demo Freight
Pro Number: 99031877

Handling Units: 18 pallets
Description: Server racks and network gear, NMFC 61700
Total Weight: 9,840 lbs

Shipper signature: J. Ramos    Date: 12/01/2026
Driver signature: T. Mills`;

const RATE_CON_CLEAN = `LONE STAR DEMO FREIGHT
LOAD CONFIRMATION
Load #: L-77310
Customer PO: 4500-1187
Carrier: Lone Star Demo Freight

Pickup: Demo Hardware Co., Dallas, TX on 12/01/2026 08:00
Delivery: Edge Site DFW-02 LLC, Ashburn, VA by 12/04/2026
Equipment: 53' dry van, air ride
Weight: 9,840 lbs
Pieces: 18

Linehaul: $3,450.00
Fuel: $620.00
Total: $4,070.00`;

const POD_CLEAN = `DELIVERY RECEIPT
Pro Number: 99031877
BOL: DH-55120
Carrier: Lone Star Demo Freight
Consignee: Edge Site DFW-02 LLC
Delivered: 12/04/2026 10:42
Pieces received: 18
Weight: 9,840 lbs
Exceptions: None
Received by: R. Alvarez`;

export const SAMPLES: Sample[] = [
  {
    id: "clean",
    title: "Clean domestic load",
    expect: "Should pass",
    docs: [
      { name: "BOL DH-55120.txt", text: BOL_CLEAN },
      { name: "Rate con L-77310.txt", text: RATE_CON_CLEAN },
      { name: "POD 99031877.txt", text: POD_CLEAN }
    ]
  },
  {
    id: "problems",
    title: "Short and damaged delivery",
    expect: "Should fail on pieces, weight, and the POD exception",
    docs: [
      { name: "BOL DH-55188.txt", text: BOL_CLEAN.replaceAll("DH-55120", "DH-55188") },
      {
        name: "Rate con L-77344.txt",
        text: RATE_CON_CLEAN.replaceAll("L-77310", "L-77344").replace("Weight: 9,840 lbs", "Weight: 10,450 lbs")
      },
      {
        name: "POD 99031901.txt",
        text: POD_CLEAN.replaceAll("DH-55120", "DH-55188")
          .replace("99031877", "99031901")
          .replace("Pieces received: 18", "Pieces received: 17")
          .replace("Weight: 9,840 lbs", "Weight: 9,310 lbs")
          .replace("Exceptions: None", "Exceptions: 1 pallet short, 1 crate damaged (forks through side)")
      }
    ]
  },
  {
    id: "export",
    title: "Export to Mexico, no ITN",
    expect: "Should fail on the missing EEI filing",
    docs: [
      {
        name: "BOL DH-60411.txt",
        text: `BILL OF LADING
BOL No.: DH-60411
PO No.: 4500-1302
Date: 12/08/2026
Shipper: Demo Hardware Co., Dallas, TX
Consignee: Demo Edge MX S. de R.L. de C.V., Queretaro, Mexico
Notify: Demo Customs Broker, Laredo, TX
Carrier: Lone Star Demo Freight
Packages: 6 crates
Gross Weight: 1,480 lbs
Export reference: (blank)`
      },
      {
        name: "Rate con L-80022.txt",
        text: `LOAD CONFIRMATION
Load #: L-80022
Customer PO: 4500-1302
Carrier: Lone Star Demo Freight
Pickup: Dallas, TX 12/08/2026
Delivery: Demo Customs Broker, Laredo, TX 12/09/2026
Weight: 1,480 lbs
Pieces: 6`
      },
      {
        name: "Commercial invoice CI-2291.txt",
        text: `COMMERCIAL INVOICE
Invoice No.: CI-2291
PO No.: 4500-1302
Exporter: Demo Hardware Co., Dallas, TX, USA
Consignee: Demo Edge MX S. de R.L. de C.V., Queretaro, Mexico
Country of Destination: Mexico
Incoterms: DAP Queretaro

HS Code        Description              Qty   Line Total (USD)
8471.50.0150   Rack servers             2     $36,800.00
8544.42.9090   Power and data cables    40    $1,150.00
8504.40.9580   Power supply units       6     $2,100.00

Total Invoice Value: $40,050.00 USD`
      },
      {
        name: "Packing list PL-2291.txt",
        text: `PACKING LIST
Ref: CI-2291
PO: 4500-1302
Shipper: Demo Hardware Co.
Consignee: Demo Edge MX S. de R.L. de C.V.
Total Packages: 6
Total Gross Weight: 1,480 lbs`
      }
    ]
  }
];
