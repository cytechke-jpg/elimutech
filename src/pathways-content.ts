// Parent-facing explanation of the CBE structure and Senior School pathways.
// Only statements that can be traced to a named public source are included. Each carries its source and a plain "verify" instruction.
// Numbers that are only known from news explainers (for example KJSEA level bands) are deliberately NOT shown to parents here.
export type PathwayText = { en: string; sw: string };
export const SOURCES = {
  framework: { title: "Basic Education Curriculum Framework (KICD)", url: "https://kicd.ac.ke/wp-content/uploads/2017/10/CURRICULUMFRAMEWORK.pdf", publisher: "KICD" },
  materials: { title: "KICD curriculum resources (CBC materials)", url: "https://kicd.ac.ke/cbc-materials/", publisher: "KICD" },
  knec: { title: "KNEC competency based assessment portal", url: "https://cba.knec.ac.ke/", publisher: "KNEC" },
};
export const STAGES = [
  { code: "foundation", grades: "PP1 – Grade 3", en: "Early years: learners build reading, number, communication, creativity and social skills through play and guided activities.", sw: "Miaka ya awali: wanafunzi hujenga stadi za kusoma, hesabu, mawasiliano, ubunifu na kijamii kupitia michezo na shughuli za kuongozwa." },
  { code: "intermediate", grades: "Grade 4 – Grade 6", en: "Upper primary: broader learning areas, with projects and practical tasks that show what a learner can do.", sw: "Msingi wa juu: maeneo mapana ya kujifunza, pamoja na miradi na kazi za vitendo zinazoonyesha uwezo wa mwanafunzi." },
  { code: "junior", grades: "Grade 7 – Grade 9", en: "Junior School: learners explore many subjects and begin to discover their interests and strengths.", sw: "Shule ya Sekondari ya Msingi: wanafunzi huchunguza masomo mengi na kuanza kugundua mapendeleo na vipaji vyao." },
  { code: "senior", grades: "Grade 10 – Grade 12", en: "Senior School: learners follow one of three pathways and choose subject combinations that the school offers.", sw: "Shule ya Sekondari ya Juu: wanafunzi hufuata mojawapo ya njia tatu na kuchagua mchanganyiko wa masomo unaotolewa na shule." },
];
export const PATHWAYS = [
  { code: "STEM", name: { en: "Science, Technology, Engineering and Mathematics (STEM)", sw: "Sayansi, Teknolojia, Uhandisi na Hisabati (STEM)" }, about: { en: "For learners drawn to science, mathematics, technology and practical problem solving.", sw: "Kwa wanafunzi wanaopenda sayansi, hisabati, teknolojia na kutatua matatizo kwa vitendo." } },
  { code: "SOCIAL_SCIENCES", name: { en: "Social Sciences", sw: "Sayansi Jamii" }, about: { en: "For learners drawn to people, society, languages, communication and how communities work.", sw: "Kwa wanafunzi wanaopenda watu, jamii, lugha, mawasiliano na jinsi jamii zinavyofanya kazi." } },
  { code: "ARTS_SPORTS", name: { en: "Arts and Sports Science", sw: "Sanaa na Sayansi ya Michezo" }, about: { en: "For learners drawn to creative arts, performance, physical education and sport.", sw: "Kwa wanafunzi wanaopenda sanaa ubunifu, maonyesho, elimu ya viungo na michezo." } },
];
export const HOME_HABITS: PathwayText[] = [
  { en: "Notice what your child chooses to do for fun and what they keep returning to. Share these with the teacher.", sw: "Angalia mtoto wako anachopenda kufanya na anachorudia mara kwa mara. Mweleze mwalimu." },
  { en: "Ask your child to explain something they learned this week, in their own words.", sw: "Mwombe mtoto aeleze alichojifunza wiki hii kwa maneno yake mwenyewe." },
  { en: "Look at the evidence in each report, not only the level. A level is one view of what a learner has shown so far.", sw: "Tazama ushahidi katika kila ripoti, si kiwango pekee. Kiwango ni mtazamo mmoja wa kile mwanafunzi ameonyesha hadi sasa." },
  { en: "Visit the school and ask which pathways and subject combinations it offers, and how choices are made.", sw: "Tembelea shule na uulize ni njia gani na mchanganyiko gani wa masomo inatoa, na jinsi uchaguzi unavyofanywa." },
];
export const CAUTION: PathwayText = {
  en: "Rules for Grade 9 assessment, pathway guidance and Senior School placement are set by the Ministry of Education and KNEC and can change. ElimuTecH does not rank learners, predict a pathway or place anyone. Confirm current rules with the school and the official pages below.",
  sw: "Kanuni za tathmini ya Gredi 9, mwongozo wa njia na uwekaji katika Shule ya Sekondari ya Juu huwekwa na Wizara ya Elimu na KNEC na zinaweza kubadilika. ElimuTecH haipangi wanafunzi kwa nafasi, haitabiri njia wala kumweka mtu shuleni. Thibitisha kanuni za sasa na shule na kurasa rasmi hapa chini.",
};
export const LEVEL_MEANING: Record<string, PathwayText> = {
  EE: { en: "Exceeding expectations: the learner showed more than the expected skill for this task.", sw: "Juu ya matarajio: mwanafunzi alionyesha zaidi ya ujuzi unaotarajiwa kwa kazi hii." },
  ME: { en: "Meeting expectations: the learner showed the expected skill for this task.", sw: "Kufikia matarajio: mwanafunzi alionyesha ujuzi unaotarajiwa kwa kazi hii." },
  AE: { en: "Approaching expectations: the learner is close and needs more practice.", sw: "Kukaribia matarajio: mwanafunzi yuko karibu na anahitaji mazoezi zaidi." },
  BE: { en: "Below expectations: the learner needs more support with this skill. This describes one piece of work, not the child.", sw: "Chini ya matarajio: mwanafunzi anahitaji msaada zaidi katika ujuzi huu. Hii inaeleza kazi moja, si mtoto." },
};
