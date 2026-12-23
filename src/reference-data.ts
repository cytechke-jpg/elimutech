// Reference content for the pilot. NOTHING here is labelled official.
//  - The pilot curriculum version is an ILLUSTRATIVE subset (is_official=false, status=draft) that must be checked against the
//    current KICD curriculum design by the school's assessment lead before use.
//  - Knowledge-base statements are short paraphrases written for this product. They carry the publisher and URL they should be
//    checked against, no page numbers are invented, and educator_evaluation stays "not_evaluated" until Kenyan educators sign off.
export const COMPETENCIES = [
  ["communication_collaboration", "Communication and collaboration", "Mawasiliano na ushirikiano"],
  ["self_efficacy", "Self-efficacy", "Kujiamini"],
  ["critical_thinking", "Critical thinking and problem solving", "Kufikiri kwa kina na kutatua matatizo"],
  ["creativity_imagination", "Creativity and imagination", "Ubunifu na mawazo ya kubuni"],
  ["citizenship", "Citizenship", "Uraia"],
  ["digital_literacy", "Digital literacy", "Ujuzi wa kidijitali"],
  ["learning_to_learn", "Learning to learn", "Kujifunza jinsi ya kujifunza"],
] as const;
export const COMPETENCY_SOURCE = "https://kicd.ac.ke/wp-content/uploads/2017/10/CURRICULUMFRAMEWORK.pdf";

export const SCALE = {
  code: "FOUR_LEVEL_PILOT", name: "Four-level performance scale (pilot)",
  note: "Labels follow the four-level wording used in public CBC guidance. Sub-levels and numerical mappings differ by stage and are NOT assumed here; confirm with the school and current KNEC/KICD guidance.",
  levels: [
    ["EE", 4, "Exceeding Expectations", "Juu ya Matarajio", "Your child shows this skill confidently and goes beyond what is expected at this stage.", "Mtoto wako anaonyesha ujuzi huu kwa ujasiri na kuvuka kiwango kinachotarajiwa katika hatua hii."],
    ["ME", 3, "Meeting Expectations", "Kufikia Matarajio", "Your child shows this skill as expected at this stage.", "Mtoto wako anaonyesha ujuzi huu kama inavyotarajiwa katika hatua hii."],
    ["AE", 2, "Approaching Expectations", "Kukaribia Matarajio", "Your child is getting there: some parts of the skill are secure and others need more practice.", "Mtoto wako anakaribia: baadhi ya sehemu za ujuzi huu zimeimarika na nyingine zinahitaji mazoezi zaidi."],
    ["BE", 1, "Below Expectations", "Chini ya Matarajio", "Your child needs more support to show this skill yet. This is a signal to help, not a final judgement.", "Mtoto wako bado anahitaji msaada zaidi kuonyesha ujuzi huu. Hii ni ishara ya kusaidia, si hukumu ya mwisho."],
  ],
} as const;

export const PILOT_VERSION = {
  code: "PILOT-G4-ILLUSTRATIVE-2026", title: "Pilot subset, Grade 4 (illustrative, unverified)", publisher: "ElimuTecH pilot (illustrative structure, not a KICD publication)",
  source_url: "https://kicd.ac.ke/cbc-materials/", applies_to: "Grade 4, pilot cohort. Illustrative outcomes only; check against the current KICD curriculum design before use.",
};
// area -> strand -> substrand -> outcomes. `skill` feeds the rubric wording; `competencies` only where the link is sensible.
export const PILOT_TREE = [
  { code: "MATH", en: "Mathematics", sw: "Hisabati", strands: [
    { code: "NUM", en: "Numbers", sw: "Namba", subs: [
      { code: "WHOLE", en: "Whole numbers", sw: "Namba kamili", outcomes: [{ code: "G4-MATH-NUM-01", en: "Read, write and compare whole numbers up to 10,000.", sw: "Kusoma, kuandika na kulinganisha namba kamili hadi 10,000.", skill_en: "reads, writes and compares whole numbers up to 10,000", skill_sw: "anasoma, anaandika na analinganisha namba kamili hadi 10,000", competencies: [["critical_thinking", "Comparing numbers requires reasoning about place value."]],
        home_en: "Ask your child to read the numbers on a shop receipt or bus fare list, then say which is bigger and how they know.", home_sw: "Mwombe mtoto asome namba kwenye risiti ya duka au orodha ya nauli, kisha aseme ipi ni kubwa na ajue kwa nini.", mat_en: "A receipt or price list", mat_sw: "Risiti au orodha ya bei" }] },
      { code: "FRAC", en: "Fractions", sw: "Visehemu", outcomes: [{ code: "G4-MATH-NUM-02", en: "Compare and order simple fractions.", sw: "Kulinganisha na kupanga visehemu rahisi.", skill_en: "compares and orders simple fractions", skill_sw: "analinganisha na kupanga visehemu rahisi", competencies: [["critical_thinking", "Ordering fractions involves problem solving with parts of a whole."]],
        home_en: "Share a chapati or a piece of paper into equal parts and ask which piece is bigger: one half or one quarter?", home_sw: "Gawanya chapati au karatasi katika sehemu sawa kisha uliza kipi ni kikubwa: nusu au robo?", mat_en: "A chapati, bread or a sheet of paper", mat_sw: "Chapati, mkate au karatasi" }] },
    ] },
    { code: "MEAS", en: "Measurement", sw: "Vipimo", subs: [
      { code: "LEN", en: "Length", sw: "Urefu", outcomes: [{ code: "G4-MATH-MEAS-01", en: "Measure and estimate length in metres and centimetres.", sw: "Kupima na kukadiria urefu kwa mita na sentimita.", skill_en: "measures and estimates length in metres and centimetres", skill_sw: "anapima na kukadiria urefu kwa mita na sentimita", competencies: [["critical_thinking", "Estimating then checking is a problem-solving routine."]],
        home_en: "Guess the length of a table or a door in hand spans, then check with a ruler or string and compare.", home_sw: "Kadiria urefu wa meza au mlango kwa shibiri, kisha ukague kwa rula au uzi na ulinganishe.", mat_en: "String or a ruler", mat_sw: "Uzi au rula" }] },
    ] },
  ] },
  { code: "ENG", en: "English", sw: "Kiingereza", strands: [
    { code: "READ", en: "Reading", sw: "Kusoma", subs: [{ code: "COMP", en: "Comprehension", sw: "Ufahamu", outcomes: [{ code: "G4-ENG-READ-01", en: "Read a short passage and answer questions about it.", sw: "Kusoma kifungu kifupi na kujibu maswali kukihusu.", skill_en: "reads a short passage and answers questions about it", skill_sw: "anasoma kifungu kifupi na kujibu maswali kukihusu", competencies: [["communication_collaboration", "Retelling and answering questions builds communication."]],
        home_en: "Read a short story or a news item together, then ask your child to retell it in their own words.", home_sw: "Someni hadithi fupi au habari pamoja, kisha mwombe mtoto aisimulie kwa maneno yake mwenyewe.", mat_en: "Any short story or newspaper item", mat_sw: "Hadithi fupi yoyote au habari ya gazeti" }] }] },
    { code: "WRITE", en: "Writing", sw: "Kuandika", subs: [{ code: "COMPO", en: "Composition", sw: "Insha", outcomes: [{ code: "G4-ENG-WRITE-01", en: "Write a short descriptive paragraph.", sw: "Kuandika aya fupi ya maelezo.", skill_en: "writes a short descriptive paragraph", skill_sw: "anaandika aya fupi ya maelezo", competencies: [["communication_collaboration", "Writing for a reader develops communication."], ["creativity_imagination", "Describing a scene draws on imagination."]],
        home_en: "Ask your child to describe their favourite place at home in four sentences, then read it aloud to the family.", home_sw: "Mwombe mtoto aeleze mahali pake pa kupenda nyumbani kwa sentensi nne, kisha aisome kwa sauti kwa familia.", mat_en: "Paper and a pencil", mat_sw: "Karatasi na penseli" }] }] },
  ] },
  { code: "KIS", en: "Kiswahili", sw: "Kiswahili", strands: [
    { code: "KUSOMA", en: "Reading", sw: "Kusoma", subs: [{ code: "UFAH", en: "Comprehension", sw: "Ufahamu", outcomes: [{ code: "G4-KIS-KUSOMA-01", en: "Read a short Kiswahili passage and answer questions about it.", sw: "Kusoma kifungu kifupi cha Kiswahili na kujibu maswali.", skill_en: "reads a short Kiswahili passage and answers questions", skill_sw: "anasoma kifungu kifupi cha Kiswahili na kujibu maswali", competencies: [["communication_collaboration", "Understanding and responding in Kiswahili builds communication."]],
        home_en: "Read a short Kiswahili story together and ask three questions: who, where and what happened.", home_sw: "Someni hadithi fupi ya Kiswahili pamoja kisha uulize maswali matatu: nani, wapi na nini kilitokea.", mat_en: "A short Kiswahili story", mat_sw: "Hadithi fupi ya Kiswahili" }] }] },
  ] },
  { code: "SCITECH", en: "Science and Technology", sw: "Sayansi na Teknolojia", strands: [
    { code: "LIVING", en: "Living things", sw: "Viumbe hai", subs: [{ code: "PLANTS", en: "Plants", sw: "Mimea", outcomes: [{ code: "G4-SCI-LIVING-01", en: "Identify the parts of a plant and what each part does.", sw: "Kutambua sehemu za mmea na kazi ya kila sehemu.", skill_en: "identifies the parts of a plant and what each part does", skill_sw: "anatambua sehemu za mmea na kazi ya kila sehemu", competencies: [["critical_thinking", "Linking parts to functions is reasoning from observation."]],
        home_en: "Look at a small plant in the compound together. Ask your child to point to the root, stem and leaf and say what each does.", home_sw: "Tazameni mmea mdogo nyumbani pamoja. Mwombe mtoto aonyeshe mizizi, shina na jani na aseme kila kimoja hufanya nini.", mat_en: "A small plant", mat_sw: "Mmea mdogo" }] }] },
  ] },
] as const;

const KICD_FW = "https://kicd.ac.ke/wp-content/uploads/2017/10/CURRICULUMFRAMEWORK.pdf";
export const KB_SOURCES = [
  { key: "framework", title: "Basic Education Curriculum Framework", publisher: "KICD", url: KICD_FW, applicability: "National framework document. Check the KICD site for the current edition.", status: "approved" },
  { key: "materials", title: "KICD curriculum resources (CBC materials)", publisher: "KICD", url: "https://kicd.ac.ke/cbc-materials/", applicability: "Curriculum designs and materials by grade. Check the page for the grade and year that apply to your child.", status: "approved" },
  { key: "cba", title: "KNEC Competency Based Assessment portal", publisher: "KNEC", url: "https://cba.knec.ac.ke/", applicability: "National assessment information. Access is for schools; parents should ask the school.", status: "approved" },
  { key: "moe", title: "Ministry of Education website", publisher: "Ministry of Education", url: "https://www.education.go.ke/", applicability: "Not yet reviewed for this guide.", status: "pending" },
] as const;

// topic, source key, [en body, sw body], locator (only when known)
export const KB_CHUNKS = [
  { topic: "What is CBC and CBE", source: "framework", en: "The Competency Based Curriculum (CBC), also called Competency Based Education (CBE), focuses on what a learner can do with what they learn: knowledge, skills and values used in real situations, not only remembering facts. The KICD curriculum framework sets out the competencies and learning areas.", sw: "Mtaala unaozingatia umilisi (CBC), pia huitwa Elimu Inayozingatia Umilisi (CBE), unalenga kile mwanafunzi anaweza kufanya kwa alichojifunza: maarifa, ujuzi na maadili yanayotumika katika maisha halisi, si kukariri ukweli pekee. Mfumo wa mtaala wa KICD unaeleza umilisi na maeneo ya kujifunza." },
  { topic: "CBC and competency based assessment difference", source: "cba", en: "CBC is the curriculum: what is taught and how learners build competencies. Competency Based Assessment (CBA) is how progress is checked: teachers collect evidence over time, such as observations, projects, practical tasks and written work, and compare it with a rubric. KNEC publishes national assessment information; school progress reports are the school's own record.", sw: "CBC ni mtaala: kinachofundishwa na jinsi wanafunzi wanavyojenga umilisi. Tathmini Inayozingatia Umilisi (CBA) ni jinsi maendeleo yanavyopimwa: walimu hukusanya ushahidi kwa muda, kama uchunguzi, miradi, kazi za vitendo na kazi za kuandika, na kuulinganisha na rubriki. KNEC huchapisha taarifa za tathmini za kitaifa; ripoti za maendeleo za shule ni kumbukumbu za shule yenyewe." },
  { topic: "Seven core competencies", source: "framework", en: "The KICD framework names seven core competencies: communication and collaboration; self-efficacy; critical thinking and problem solving; creativity and imagination; citizenship; digital literacy; and learning to learn. Not every lesson or task builds all seven, so a report only links a competency where the task supports it.", sw: "Mfumo wa KICD unataja umilisi saba wa msingi: mawasiliano na ushirikiano; kujiamini; kufikiri kwa kina na kutatua matatizo; ubunifu na mawazo ya kubuni; uraia; ujuzi wa kidijitali; na kujifunza jinsi ya kujifunza. Si kila somo au kazi hujenga umilisi wote saba, kwa hiyo ripoti huunganisha umilisi tu pale kazi inapouunga mkono." },
  { topic: "Performance levels rubric Exceeding Meeting Approaching Below", source: "cba", en: "Rubrics describe performance in levels. A common four-level wording is Exceeding, Meeting, Approaching and Below Expectations. Exact labels, sub-levels and any numbers differ by stage and by official guidance, so do not assume the same labels or points apply everywhere. Check the rubric your school uses and ask the teacher if unsure.", sw: "Rubriki hueleza utendaji katika viwango. Maneno ya kawaida ya viwango vinne ni Juu ya Matarajio, Kufikia Matarajio, Kukaribia Matarajio na Chini ya Matarajio. Majina kamili, viwango vidogo na namba yoyote hutofautiana kulingana na hatua na mwongozo rasmi, kwa hiyo usidhani maneno au alama zile zile zinatumika kila mahali. Angalia rubriki ya shule yako na umuulize mwalimu ukiwa na shaka." },
  { topic: "What does this rubric descriptor mean", source: "materials", en: "A rubric descriptor says what a learner can usually do at one level of a skill. It describes evidence seen in class tasks, not a person. In your child's ElimuTecH report, open Explain this report to see the descriptor in plain language beside the task, date and teacher note. Official designs and rubrics are published by KICD.", sw: "Kielezo cha rubriki kinasema mwanafunzi anaweza kufanya nini kwa kawaida katika kiwango fulani cha ujuzi. Kinaeleza ushahidi unaoonekana kwenye kazi za darasani, si mtu. Katika ripoti ya mtoto wako ya ElimuTecH, fungua Eleza ripoti hii kuona kielezo kwa lugha rahisi kando ya kazi, tarehe na maoni ya mwalimu. Miundo na rubriki rasmi huchapishwa na KICD." },
  { topic: "Support skill at home everyday materials", source: "materials", en: "Home activities are most useful when they match a specific skill in the report. ElimuTecH shows activities your school has reviewed under What can we try next, using everyday materials you already have. For official curriculum materials by grade, see the KICD curriculum resources page.", sw: "Shughuli za nyumbani zinasaidia zaidi zikilingana na ujuzi maalum kwenye ripoti. ElimuTecH huonyesha shughuli ambazo shule yako imezikagua chini ya Tunaweza kujaribu nini baadaye, kwa kutumia vifaa vya kawaida ulivyo navyo. Kwa nyenzo rasmi za mtaala kwa kila darasa, tazama ukurasa wa rasilimali za mtaala wa KICD." },
  { topic: "Senior School pathways", source: "materials", en: "Senior School (Grades 10 to 12) is organised into pathways: STEM, Social Sciences, and Arts and Sports Science. Not every school offers every pathway or subject combination. Verify current guidance with the school and on official KICD and Ministry of Education pages. This guide does not recommend a pathway for any child.", sw: "Shule ya Upili Mwandamizi (Darasa la 10 hadi 12) imepangwa katika njia: STEM, Sayansi ya Jamii, na Sanaa na Sayansi ya Michezo. Si kila shule hutoa kila njia au mchanganyiko wa masomo. Thibitisha mwongozo wa sasa na shule na kwenye kurasa rasmi za KICD na Wizara ya Elimu. Mwongozo huu haupendekezi njia kwa mtoto yeyote." },
  { topic: "School progress versus national assessment results", source: "cba", en: "A school progress report in ElimuTecH shows the school's own assessments of your child's work. It is not a national assessment result and does not predict placement. National assessment information comes from KNEC, and the school can explain how the two relate.", sw: "Ripoti ya maendeleo ya shule katika ElimuTecH inaonyesha tathmini za shule yenyewe kuhusu kazi ya mtoto wako. Si matokeo ya tathmini ya kitaifa na haitabiri uwekaji. Taarifa za tathmini za kitaifa hutoka KNEC, na shule inaweza kueleza uhusiano wa mambo hayo mawili." },
  { topic: "Missing not assessed absent evidence", source: "cba", en: "In your child's report, Missing, Not assessed and Absent mean there is no evidence for that task yet. They are not low marks and are not counted as low performance. Ask the teacher if you would like to know what is still needed.", sw: "Katika ripoti ya mtoto wako, Haipo, Haijatathminiwa na Hakuwepo humaanisha hakuna ushahidi bado kwa kazi hiyo. Si alama za chini na hazihesabiwi kama utendaji wa chini. Muulize mwalimu ukitaka kujua kinachohitajika bado." },
] as const;

export const FAQ = [
  { topic: "What is CBC and CBE", en: ["What is CBC/CBE?", "What is the competency based curriculum?"], sw: ["CBC/CBE ni nini?", "Mtaala unaozingatia umilisi ni nini?"] },
  { topic: "CBC and competency based assessment difference", en: ["How does CBC differ from competency based assessment?"], sw: ["CBC inatofautianaje na tathmini inayozingatia umilisi?"] },
  { topic: "Seven core competencies", en: ["What are the seven core competencies?"], sw: ["Umilisi saba wa msingi ni upi?"] },
  { topic: "Performance levels rubric Exceeding Meeting Approaching Below", en: ["What do Exceeding, Meeting, Approaching and Below Expectations mean?"], sw: ["Juu ya Matarajio, Kufikia Matarajio, Kukaribia Matarajio na Chini ya Matarajio inamaanisha nini?"] },
  { topic: "What does this rubric descriptor mean", en: ["What does this rubric descriptor mean?"], sw: ["Kielezo hiki cha rubriki kinamaanisha nini?"] },
  { topic: "Support skill at home everyday materials", en: ["How can I support this skill at home with everyday materials?"], sw: ["Ninawezaje kusaidia ujuzi huu nyumbani kwa vifaa vya kawaida?"] },
  { topic: "Senior School pathways", en: ["What are Senior School pathways?", "Where do I verify current guidance on pathways?"], sw: ["Njia za Shule ya Upili Mwandamizi ni zipi?", "Nithibitishe wapi mwongozo wa sasa wa njia?"] },
  { topic: "School progress versus national assessment results", en: ["Is a school report the same as a national assessment result?"], sw: ["Je, ripoti ya shule ni sawa na matokeo ya tathmini ya kitaifa?"] },
  { topic: "Missing not assessed absent evidence", en: ["What does Missing or Not assessed mean?"], sw: ["Haipo au Haijatathminiwa inamaanisha nini?"] },
] as const;

const NEXT: Record<string, { en: string; sw: string }> = {
  EE: { en: "Keep encouraging curiosity. Ask your child to explain how they did it, or to try a harder version.", sw: "Endelea kuhimiza udadisi. Mwombe mtoto aeleze alivyofanya, au ajaribu toleo gumu zaidi." },
  ME: { en: "Keep practising a little and often, and celebrate what your child can already do.", sw: "Endeleeni kufanya mazoezi kidogo mara kwa mara, na mpongeze mtoto kwa anachoweza tayari." },
  AE: { en: "A short, regular practice at home can help. Start with the activity below and keep it relaxed.", sw: "Mazoezi mafupi ya mara kwa mara nyumbani yanaweza kusaidia. Anzeni na shughuli iliyo hapa chini na mfanye kwa utulivu." },
  BE: { en: "Your child needs more support with this skill yet. Try the activity below and please speak with the teacher about how to help.", sw: "Mtoto wako bado anahitaji msaada zaidi kuhusu ujuzi huu. Jaribuni shughuli iliyo hapa chini na tafadhali zungumza na mwalimu kuhusu jinsi ya kusaidia." },
};
export const TEMPLATES = [
  ...["EE", "ME", "AE", "BE"].flatMap((lv) => (["en", "sw"] as const).map((lang) => ({ kind: "next", level_code: lv, lang, body: NEXT[lv][lang] }))),
  { kind: "limits", level_code: null, lang: "en", body: "This summary is based on {n} piece(s) of evidence from {from} to {to}. It shows the school's assessment of your child's work in class, not a national assessment result, and it does not predict future placement." },
  { kind: "limits", level_code: null, lang: "sw", body: "Muhtasari huu unatokana na ushahidi {n} kuanzia {from} hadi {to}. Unaonyesha tathmini ya shule kuhusu kazi ya mtoto wako darasani, si matokeo ya tathmini ya kitaifa, na hautabiri uwekaji wa baadaye." },
  { kind: "teacher_questions", level_code: null, lang: "en", body: "What would help most to practise this skill next?|Is there other work that shows this skill that I have not seen?|When would be a good time to talk?" },
  { kind: "teacher_questions", level_code: null, lang: "sw", body: "Ni nini kingesaidia zaidi kufanyia mazoezi ujuzi huu?|Je, kuna kazi nyingine inayoonyesha ujuzi huu ambayo sijaiona?|Ni wakati gani mzuri wa kuzungumza?" },
] as const;

export const OFFICIAL_LINKS = [
  { title: "KICD Basic Education Curriculum Framework", url: KICD_FW, description: "Official framework that names the core competencies, learning areas and pertinent and contemporary issues.", kind: "reference_link" },
  { title: "KICD curriculum resources (CBC materials)", url: "https://kicd.ac.ke/cbc-materials/", description: "Official curriculum designs and learning materials published by KICD.", kind: "reference_link" },
  { title: "KNEC Competency Based Assessment portal", url: "https://cba.knec.ac.ke/", description: "KNEC's portal for competency based assessment. Schools use their own authorised access; ElimuTecH does not connect to it or ask for its credentials.", kind: "reference_link" },
  { title: "Office of the Data Protection Commissioner (Kenya)", url: "https://www.odpc.go.ke/", description: "Guidance and registration information under the Data Protection Act, 2019. Read before processing learner data.", kind: "research_note" },
  { title: "UNESCO guidance on generative AI in education and research", url: "https://www.unesco.org/en/articles/guidance-generative-ai-education-and-research", description: "Human-centred guidance on using generative AI in education.", kind: "research_note" },
] as const;
