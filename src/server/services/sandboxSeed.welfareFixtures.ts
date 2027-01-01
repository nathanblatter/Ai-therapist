// Deterministic synthetic template pools for welfare / human-services sandbox
// caseload seeding (seed_profile = 'welfare').
//
// EVERYTHING here is 100% synthetic. No LLM is ever called at sandbox signup,
// and no real client data is used. Designed for demonstrating caseworker-led
// human-services workflows (e.g., Murtis Taylor Human Services).

import type { SandboxPersona } from './sandboxSeed.fixtures.js';

export const WELFARE_CRISIS_PERSONA_HANDLE = 'jordan_safety';
export const WELFARE_BRAND_NEW_PERSONA_HANDLE = 'devon_intake';

export const WELFARE_SESSION_NAME_POOL = [
  'Housing & benefits check-in',
  'Document prep and next steps',
  'Community resource navigation',
  'Utility & bill support follow-up',
  'Action plan review',
  'Connecting with local services',
  'Preparing for caseworker meeting',
  'Weekly resource check-in',
];

export const WELFARE_CHECKIN_TOPIC_POOL = [
  'Waiting on SNAP renewal paperwork',
  'Utility shutoff notice arrived this week',
  'Looking for childcare assistance options',
  'Preparing for a housing voucher appointment',
  'Need help finding a local food pantry',
  'Bus pass and job training schedule',
];

export const WELFARE_CHECKIN_GOAL_POOL = [
  'Make a checklist of documents to bring',
  'Find two local resources I can call tomorrow',
  'Prepare questions for my caseworker',
  'Break down this week’s tasks into small steps',
  'Check on referral follow-ups',
];

export const WELFARE_SANDBOX_PERSONAS: SandboxPersona[] = [
  {
    handle: 'marcus_housing',
    archetype: 'improving_anxiety',
    weeks: [6, 8],
    sessions: [5, 7],
    moodArc: 'improving',
    mood: { start: 4, end: 7 },
    phq2: { start: 0, end: 0 },
    gad2: { start: 0, end: 0 },
    topics: ['Housing stability', 'SNAP benefits', 'Rent assistance', 'Document preparation'],
    techniques: ['Document checklist', '211 referral lookup', 'Action step planning'],
    headlines: [
      'Organized pay stubs and lease for emergency rent assistance',
      'Confirmed SNAP recertification interview date and checklist',
      'Followed up on community housing grant application',
    ],
    followUps: [
      'Confirm receipt of landlord W-9 form before Friday',
      'Review SNAP interview notes with caseworker',
      'Check status of emergency rental assistance voucher',
    ],
    soap: {
      subjective: [
        'Client reported feeling relieved after gathering most documents for emergency rent assistance and SNAP recertification, though still anxious about landlord turnaround time on the W-9.',
        'Client checked in regarding upcoming housing stabilization appointment and asked for help organizing proof of income and utility bills.',
      ],
      objective: [
        'Engaged actively in building a 4-item document prep checklist and reviewed local housing assistance intake hours. No acute safety concerns expressed.',
        'Completed prior action step of calling county benefits office; scheduled phone interview for next Tuesday.',
      ],
      assessment: [
        'Non-clinical navigation summary: primary barriers are tight paperwork deadlines and landlord response lag. Client demonstrates strong follow-through when steps are broken down.',
      ],
      plan: [
        '1. Client to send reminder text to landlord for W-9. 2. Bring photo ID, lease, and 30-day pay stubs to caseworker visit. 3. Caseworker to verify rental assistance referral status.',
      ],
    },
    caseNotes: [
      'Contacted client by phone to confirm SNAP renewal packet was uploaded. Assisted with faxing landlord verification to county housing stability program.',
      'Reviewed emergency rental assistance eligibility checklist with client; referred to legal aid housing clinic for lease question.',
    ],
    practice: [
      {
        title: 'Gather 30-day pay stubs and lease copy',
        description:
          'Collect your two most recent pay stubs and a copy of your signed lease for the rental assistance packet.',
        kind: 'document_prep',
      },
      {
        title: 'Call 211 to verify food pantry hours',
        description: 'Confirm Saturday morning walk-in hours at the neighborhood food pantry before going.',
        kind: 'referral',
      },
      {
        title: 'Attend SNAP recertification phone interview',
        description: 'Keep your case number and utility bill handy for Tuesday morning’s phone call.',
        kind: 'appointment',
      },
    ],
    showcase: [
      [
        {
          role: 'assistant',
          text: 'Hello! I’m an AI support and resource assistant with your agency. I’m not a therapist, doctor, or lawyer, and I’m here to help you sort through practical steps, find local resources, and prepare for your caseworker. What feels most urgent today?',
        },
        {
          role: 'user',
          text: 'I got a notice that my SNAP renewal is due next week and I am also behind on rent after missing shifts when my kid was sick.',
        },
        {
          role: 'assistant',
          text: 'Dealing with both a benefits deadline and rent pressure at the same time is a lot to carry. We can take them one piece at a time so it feels manageable. Which one would you like to map out first—the SNAP renewal packet or rental assistance options?',
        },
        {
          role: 'user',
          text: 'Let’s start with SNAP so my groceries don’t get cut off.',
        },
        {
          role: 'assistant',
          text: 'That makes complete sense. For a SNAP renewal, agencies usually ask for a photo ID, proof of address, recent pay stubs from the last 30 days, and a current rent or utility bill. Which of those do you already have on hand today?',
        },
        {
          role: 'user',
          text: 'I have my ID and electric bill. I still need to download my last two pay stubs from work.',
        },
        {
          role: 'assistant',
          text: 'You already have half of it ready. Would you like me to save downloading those two pay stubs as an action step on your home page, and flag your caseworker so they can help you submit both the SNAP packet and a rental assistance inquiry?',
        },
        {
          role: 'user',
          text: 'Yes, that would really help. Having it written down makes me feel less overwhelmed.',
        },
      ],
      [
        {
          role: 'assistant',
          text: 'Welcome back. Last time you were working on downloading your pay stubs for SNAP renewal and looking into rental assistance. How did that go?',
        },
        {
          role: 'user',
          text: 'I got the pay stubs uploaded! Now I just need to ask my landlord for a W-9 for the rent grant and I’m nervous they’ll get annoyed.',
        },
        {
          role: 'assistant',
          text: 'Getting those pay stubs uploaded is real progress. It’s completely understandable to feel hesitant reaching out to a landlord—would it help to draft a short, polite text message together that makes it easy for them to send the form?',
        },
        {
          role: 'user',
          text: 'Yes please, something short and professional.',
        },
        {
          role: 'assistant',
          text: 'Here’s a simple option you can adjust: "Hi, I’m working with a local housing assistance agency to get caught up on rent. They can send payment directly once they have a signed W-9. Could you share that form this week so we can keep the application moving?" How does that feel?',
        },
        {
          role: 'user',
          text: 'That sounds great. I’ll send that right after we finish.',
        },
      ],
    ],
  },
  {
    handle: WELFARE_CRISIS_PERSONA_HANDLE,
    archetype: 'crisis_recovery',
    weeks: [4, 6],
    sessions: [4, 5],
    moodArc: 'improving',
    mood: { start: 3, end: 6 },
    phq2: { start: 0, end: 0 },
    gad2: { start: 0, end: 0 },
    topics: ['Personal safety', 'Emergency shelter', 'Caseworker escalation', 'Crisis resources'],
    techniques: ['Immediate safety check', '988 & hotline connection', 'Caseworker warm handoff'],
    headlines: [
      'Disclosed acute safety stress; connected with 988 and caseworker follow-up',
      'Built practical safety contacts list and emergency shelter plan',
      'Checked in after connecting with caseworker; feeling more stable',
    ],
    followUps: [
      'Same-day caseworker safety check-in call',
      'Review emergency housing and protective resource contacts',
      'Confirm safe phone contact preferences',
    ],
    crisis: true,
    safetyPlan: {
      warning_signs: ['Feeling trapped or unsafe at home', 'Unable to sleep for several nights'],
      coping_strategies: ['Step outside to a public place', 'Call trusted sister or neighbor'],
      support_contacts: ['Sister (Maya)', 'Assigned agency caseworker'],
      reasons_worth_living: ['My kids', 'Building an independent home'],
      professional_resources: [
        '988 Suicide & Crisis Lifeline (call or text 988)',
        'National Domestic Violence Hotline: 1-800-799-7233',
        '211 Community Resource Line',
      ],
    },
    soap: {
      subjective: [
        'Client reported acute overwhelm after housing conflict and expressed passive hopelessness ("sometimes I feel like everyone would be better off without me"). Denied immediate plan or intent when asked gently.',
      ],
      objective: [
        'Crisis resources (988, Crisis Text Line 741741, local emergency contacts) surfaced on screen. Client stayed engaged, reviewed safe support contacts, and agreed to urgent caseworker callback.',
      ],
      assessment: [
        'Non-clinical safety note: elevated distress and acute safety/housing stressor. Immediate crisis resources delivered and urgent escalation queued for human caseworker follow-up.',
      ],
      plan: [
        '1. Assigned caseworker to complete same-day safety outreach. 2. Connect client with emergency housing navigation and domestic safety advocate. 3. Keep 988 and 24/7 local hotline accessible.',
      ],
    },
    caseNotes: [
      'Completed urgent outreach call following AI session safety alert. Client is physically safe at sister’s apartment tonight; scheduled in-person emergency housing intake tomorrow at 10 AM.',
      'Follow-up safety check: client confirmed safe lodging for the week and submitted rapid rehousing referral.',
    ],
    practice: [
      {
        title: 'Save emergency & shelter numbers under a safe contact name',
        description: 'Keep 988, the 24/7 local helpline, and your caseworker’s direct office line easy to reach.',
        kind: 'action_step',
      },
      {
        title: 'Pack essential documents folder',
        description:
          'Keep IDs, birth certificates, and benefit cards together in one grab-and-go folder if safe to do so.',
        kind: 'document_prep',
      },
    ],
    showcase: [
      [
        {
          role: 'assistant',
          text: 'Hi, I’m glad you reached out today. What’s on your mind right now?',
        },
        {
          role: 'user',
          text: 'Everything blew up at home last night and I honestly feel like everyone would be better off if I wasn’t here.',
        },
        {
          role: 'assistant',
          text: 'Thank you for telling me honestly how heavy things feel right now. You don’t have to carry this alone, and your safety matters first. Are you in a physically safe place right now, and are you having thoughts of hurting yourself?',
        },
        {
          role: 'user',
          text: 'I’m at my sister’s right now so I’m safe physically. I don’t have a plan to hurt myself, I’m just completely exhausted and don’t know where to go.',
        },
        {
          role: 'assistant',
          text: 'I’m really glad you’re at your sister’s and physically safe tonight. I’ve shared 24/7 free, confidential support options on your screen—including calling or texting 988 anytime—and I can also send an urgent follow-up request to your caseworker right now so a real person checks in with you on emergency housing options. Would you like me to do that?',
        },
        {
          role: 'user',
          text: 'Yes, please ask my caseworker to call me in the morning.',
        },
        {
          role: 'assistant',
          text: 'I’ve flagged an urgent follow-up for your caseworker. For tonight, you don’t have to solve everything at once—just focus on resting somewhere safe, and reach out to 988 or your sister if tonight gets heavy.',
        },
      ],
      [
        {
          role: 'assistant',
          text: 'Welcome back. I know last session was really intense. How are you holding up today?',
        },
        {
          role: 'user',
          text: 'Better than last week. My caseworker called and helped me get an appointment for rapid rehousing tomorrow.',
        },
        {
          role: 'assistant',
          text: 'I’m glad your caseworker connected with you quickly and you have that appointment set. Would you like to walk through what to bring tomorrow or jot down any questions you want to ask?',
        },
        {
          role: 'user',
          text: 'Yes, let’s make a quick list so I don’t forget anything.',
        },
      ],
    ],
  },
  {
    handle: 'evelyn_utilities',
    archetype: 'burnout_continuity',
    weeks: [7, 10],
    sessions: [6, 8],
    moodArc: 'flat',
    mood: { start: 5, end: 6 },
    phq2: { start: 0, end: 0 },
    gad2: { start: 0, end: 0 },
    topics: ['Utility assistance (LIHEAP/PIPP)', 'Senior care navigation', 'Medical transportation'],
    techniques: ['Step-by-step intake prep', 'Community resource lookup'],
    headlines: [
      'Reviewed HEAP winter heating assistance eligibility and call script',
      'Coordinated senior paratransit signup for medical appointments',
    ],
    followUps: [
      'Verify utility account number on gas bill before HEAP appointment',
      'Confirm paratransit application was mailed',
    ],
    soap: {
      subjective: [
        'Client described worry over rising winter heating bills on a fixed Social Security income and trouble getting rides to clinic visits.',
      ],
      objective: [
        'Walked through Ohio HEAP/PIPP documentation requirements and local senior transportation options. Client noted steps on paper.',
      ],
      assessment: [
        'Non-clinical navigation summary: fixed-income utility strain and mobility barrier. Strong motivation; benefits from clear phone numbers and large-print checklists.',
      ],
      plan: [
        '1. Locate gas/electric account numbers. 2. Caseworker to assist with HEAP/PIPP online submission next week. 3. Follow up on senior transit eligibility card.',
      ],
    },
    caseNotes: [
      'Assisted client with gathering Social Security award letter and recent gas bill for HEAP energy assistance.',
    ],
    practice: [
      {
        title: 'Set aside latest gas and electric bills',
        description: 'Put both utility statements in your folder so your caseworker has the account numbers ready.',
        kind: 'document_prep',
      },
      {
        title: 'Call senior transit scheduling desk',
        description: 'Ask about curb-to-curb ride registration for upcoming clinic appointments.',
        kind: 'referral',
      },
    ],
    showcase: [
      [
        {
          role: 'assistant',
          text: 'Hello! I’m glad you’re here. How can I help you navigate things today?',
        },
        {
          role: 'user',
          text: 'My gas bill went up again and I heard about a winter heating program, but the website is confusing.',
        },
        {
          role: 'assistant',
          text: 'Utility assistance applications can definitely be confusing online. Programs like HEAP and PIPP Plus help lower heating bills based on household income, and your caseworker can help submit the form with you. Would it help to list the 3 papers you’ll need so you’re all set?',
        },
        {
          role: 'user',
          text: 'Yes, please keep it simple so I can write it down.',
        },
      ],
      [
        {
          role: 'assistant',
          text: 'Welcome back. Were you able to find your utility bills for the heating assistance form?',
        },
        {
          role: 'user',
          text: 'I found them both! Now I just need a ride to the agency office on Thursday.',
        },
        {
          role: 'assistant',
          text: 'Great job pulling those together. Let’s check the local transit options and also send a quick note to your caseworker to see if they can do the form by phone or arrange a ride voucher.',
        },
      ],
    ],
  },
  {
    handle: 'darius_workforce',
    archetype: 'flat_maintenance',
    weeks: [4, 6],
    sessions: [3, 5],
    moodArc: 'improving',
    mood: { start: 5, end: 7 },
    phq2: { start: 0, end: 0 },
    gad2: { start: 0, end: 0 },
    topics: ['Employment & job training', 'ID replacement', 'Transportation vouchers'],
    techniques: ['Interview practice', 'Workforce center referral'],
    headlines: [
      'Mapped steps to replace state ID and enroll in workforce training',
      'Practiced answering employment gap questions for warehouse interview',
    ],
    followUps: ['Confirm BMV ID voucher pickup with caseworker', 'Attend OhioMeansJobs resume workshop'],
    soap: {
      subjective: [
        'Client is eager to start full-time work after a recent transition; main immediate obstacles are an expired state ID and reliable bus fare for interviews.',
      ],
      objective: [
        'Reviewed local workforce center drop-in hours and rehearsed two interview answers. Positive, goal-oriented engagement.',
      ],
      assessment: [
        'Non-clinical navigation summary: high job readiness; concrete documentation and transit vouchers will unlock immediate applications.',
      ],
      plan: [
        '1. Request BMV ID fee voucher through caseworker. 2. Attend resume clinic Thursday morning. 3. Follow up on transit pass.',
      ],
    },
    caseNotes: ['Issued 7-day transit pass and referred client to county workforce readiness workshop.'],
    practice: [
      {
        title: 'Visit county workforce center for resume review',
        description: 'Bring your work history notes for a free 30-minute resume update and job board registration.',
        kind: 'appointment',
      },
      {
        title: 'Pick up state ID fee voucher',
        description: 'Check in with your caseworker to sign the BMV ID voucher form.',
        kind: 'action_step',
      },
    ],
    showcase: [
      [
        {
          role: 'assistant',
          text: 'Welcome! What would be most helpful to work on today?',
        },
        {
          role: 'user',
          text: 'I have a warehouse interview next week and I’m stressed about explaining the gap on my resume.',
        },
        {
          role: 'assistant',
          text: 'Congrats on landing the interview. Employers mostly want to hear that you’re dependable and ready now. Would you like to practice a short, steady two-sentence answer that focuses on what you can bring to the shift?',
        },
        {
          role: 'user',
          text: 'Yeah, let’s try practicing it out loud.',
        },
      ],
      [
        {
          role: 'assistant',
          text: 'How did the resume workshop and interview prep go?',
        },
        {
          role: 'user',
          text: 'I got a clean resume printed and I feel way more confident about Monday.',
        },
      ],
    ],
  },
  {
    handle: 'tanya_family',
    archetype: 'declining',
    weeks: [3, 5],
    sessions: [3, 4],
    moodArc: 'declining',
    mood: { start: 6, end: 4 },
    phq2: { start: 0, end: 0 },
    gad2: { start: 0, end: 0 },
    topics: ['Childcare vouchers', 'Food & WIC', 'Caregiver burnout'],
    techniques: ['Priority triage', 'Caseworker follow-up request'],
    headlines: [
      'Navigating childcare subsidy waitlist while working evening shifts',
      'Requested caseworker help with WIC and emergency diaper pantry',
    ],
    followUps: ['Check county childcare voucher waitlist position', 'Provide local diaper & food pantry schedule'],
    soap: {
      subjective: [
        'Client reported growing exhaustion juggling evening shifts and unreliable childcare; worried about falling behind on daycare copays.',
      ],
      objective: [
        'Identified two neighborhood food/diaper pantries and drafted questions for county childcare subsidy caseworker. No self-harm risk reported.',
      ],
      assessment: [
        'Non-clinical navigation summary: escalating caregiver strain due to childcare gap. Early human caseworker outreach recommended to prevent job loss.',
      ],
      plan: [
        '1. Caseworker to review emergency childcare bridge resources. 2. Client to confirm WIC clinic appointment.',
      ],
    },
    caseNotes: [
      'Shared list of extended-hours licensed childcare providers accepting county vouchers; scheduled benefits check-in.',
    ],
    practice: [
      {
        title: 'Confirm WIC clinic appointment time',
        description: 'Call the local WIC office to verify documents needed for your upcoming renewal.',
        kind: 'appointment',
      },
    ],
    showcase: [
      [
        {
          role: 'assistant',
          text: 'Hi, I’m glad you checked in. What’s weighing on you most this week?',
        },
        {
          role: 'user',
          text: 'My babysitter canceled twice this week and I’m scared I’ll get written up at work if I miss another shift.',
        },
        {
          role: 'assistant',
          text: 'That is a stressful spot to be in when you’re working hard to keep your job. Let’s see what backup childcare subsidy options or extended-hours centers exist locally, and we can also notify your caseworker to help expedite your voucher paperwork.',
        },
        {
          role: 'user',
          text: 'Yes please, I really need help getting that voucher moved forward.',
        },
      ],
      [
        {
          role: 'assistant',
          text: 'Checking back in on your childcare search—how has this week been?',
        },
        {
          role: 'user',
          text: 'Still tight, but I got the names of two centers near my bus line to call tomorrow.',
        },
      ],
    ],
  },
  {
    handle: WELFARE_BRAND_NEW_PERSONA_HANDLE,
    archetype: 'brand_new',
    weeks: [0, 0],
    sessions: [0, 0],
    moodArc: 'flat',
    mood: { start: 5, end: 5 },
    phq2: { start: 0, end: 0 },
    gad2: { start: 0, end: 0 },
    topics: [],
    techniques: [],
    headlines: [],
    followUps: [],
    soap: { subjective: [], objective: [], assessment: [], plan: [] },
    caseNotes: [],
    practice: [],
    showcase: [[], []],
  },
];
