# Account & sign-in

How a person signs in — e-mail code, SMS code, Google or badge — where each
works, what a first sign-in asks for, what a badge tap reaches at the
kiosk, and the Nutzungsverlauf. Terms: see the [glossary](README.md#glossary).

## Ways to sign in

- **ACC-1** A person signs in with an e-mail code, an SMS code, Google or a badge; each device offers a fixed set of them — ADR-0022, ADR-0031:

  | Way | Own device | Kiosk | Needs |
  |---|---|---|---|
  | e-mail code | yes | yes | an account; a new e-mail address can create one |
  | SMS code | yes | yes | a mobile number verified on the profile; a phone number alone creates no account |
  | Google | yes | no | — |
  | badge tap | no (ACC-11) | yes | a registered badge (unregistered: KIO-13) |

- **ACC-3** The link in the e-mail-code mail signs in the device that opens it. — ADR-0021
- **ACC-11** A badge tap on an own device signs nobody in and is never checked with the server, so a registered, an unregistered and a deactivated badge are answered alike: it opens the checkout app's sign-in page, which tells the person that their device read the badge, that the badge is used at the kiosk and the machine terminals, and that on their device they sign in instead (ACC-1); a person already signed in there is not told and continues as on opening the app (CHK-2). — ADR-0022, #602

## First sign-in

- **ACC-2** A signed-in person without a complete profile completes the welcome onboarding before anything else, on an own device and at the kiosk alike — a restricted session after a code (ACC-4). — ADR-0022, #595, #849

## At the kiosk

- **ACC-4** A restricted session reaches the checkout, paying a membership that waits in it included (MEM-1, MEM-5); the account, buying a badge (MEM-38) and the welcome onboarding past its first step (ACC-2) only after a code (ACC-5). — ADR-0041, ADR-0022, #849, #877, #879
- **ACC-5** At the kiosk, an e-mail or SMS code opens for 15 min what a restricted session reaches only after one (ACC-4); it is entered at sign-in (ACC-1), or asked for when that is wanted without a code. — ADR-0041, #849
- **ACC-7** The code a restricted session is asked for (ACC-5) goes only to the account's own e-mail address or its verified mobile number; no other address or number can be entered for it. — ADR-0041
- **ACC-8** When a restricted session is asked for a code (ACC-5), the e-mail address and the mobile number it can go to (ACC-7) are shown only masked: of the e-mail address the first two characters of the name and of the domain plus the top-level domain, of the number the country code, the first two and the last two digits. — ADR-0041
- **ACC-9** At the kiosk, while no code has been entered in the last 15 min (ACC-5), a restricted session shows the account's e-mail address in the header menu only masked as in ACC-8; once a code is entered, it shows it in full. — #668
- **ACC-10** At the kiosk, while no code has been entered in the last 15 min (ACC-5), Bezahlen names the e-mail address a restricted session's document goes to only masked as in ACC-8, before the commit (CHK-21) as after it (CHK-23); once a code is entered, it names it in full. — #668

## Nutzungsverlauf

- **ACC-6** The Nutzungsverlauf lists each of the person's checkouts awaiting payment (BIL-49), with its amount, as a payment still being confirmed. — #812

## Open questions

- [NEEDS CLARIFICATION] A restricted session with an incomplete profile whose account has neither an e-mail address nor a mobile number verified for SMS sign-in can't enter a code (ACC-5), so it can't complete the welcome onboarding at the kiosk (ACC-2, ACC-4). What does it get instead — and the same for a person who cancels the code? — #849

## Retired

<!-- `- ACC-n — <PR that retired it>` -->
