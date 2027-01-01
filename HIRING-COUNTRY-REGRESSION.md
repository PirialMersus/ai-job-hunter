# Explicit hiring-country regression

## Observed defect

On 1 January 2027, the candidate noticed that the digest recommended a graphic design vacancy despite its explicit Cambodia-only hiring location. The public source is:

https://himalayas.app/companies/rma-group-company-limited/jobs/graphic-designer-kgm

The public API lookup returned the following relevant fields (other fields omitted):

    title: Graphic Designer (KGM)
    locationRestrictions: ["Cambodia"]
    timezoneRestrictions: [7]

The API documents locationRestrictions as countries where candidates must be based; timezoneRestrictions is a separate field:

https://himalayas.app/docs/remote-jobs-api

The old adapter flattened the array to an ordinary location string. The old filter checked a limited list of country names, which omitted Cambodia. The AI could consequently classify the location as uncertain.

## Change and local evidence

- Source-declared permitted countries are matched against the profile country independently of AI.
- A confirmed foreign-only restriction excludes the vacancy before AI and from default listings/alerts, including historical rows. A documented relocation and visa-sponsorship option remains conditional. Missing/ambiguous data remains uncertain; the explicit empty Himalayas list represents worldwide.
- User-saved records and notification history are preserved; opening a saved excluded record shows the verified restriction.
- The regression test replays a historical RMA digest row with the reported uncertain geography, then verifies its exclusion. The fixture uses mocked skills/scores rather than claiming unverified employer requirements.
- Tests exercise both existing candidate profiles, a different permitted country, valid Ukrainian and worldwide locations, unknown/missing data, country-list parsing, source updates, and repeat-notification protection.

No production data, credentials, candidate identity details, or private messages are used in the regression fixture. This file documents the candidate's observation, public source verification, AI-assisted implementation and local tests, not a claim that the specific RMA listing remains stored in production.
