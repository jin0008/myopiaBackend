import re,glob,json,sys
OWN = [
 ("isPatientInHospital","병원 소속 환자"),("hospital_id: req.healthcare_professional","내 병원"),
 ("req.healthcare_professional!.hospital_id","내 병원"),("req.healthcare_professional.hospital_id","내 병원"),
 ("user_id: req.authSession","내 계정"),("req.authSession!.user_id","내 계정"),("req.authSession?.user_id","내 계정"),
 ("req.mobileUser","앱 사용자"),("requireAppUser","앱 사용자"),("loadOwnedChild","내 자녀"),("getOwnedChild","내 자녀"),("findOwnedChild","내 자녀"),("guardChild","내 자녀"),("ownedChild","내 자녀"),("assertChild","내 자녀"),("childOf","내 자녀"),("parent_child_link","보호자-자녀 연결"),
 ("req.partner","파트너 계정"),("partnerId","파트너 계정"),("hospital_account_id","파트너 계정"),
 ("siteAdminRequired","사이트 관리자"),("hospitalAdminRequired","병원 관리자"),("is_site_admin","사이트 관리자"),
]
AUTH = ["siteAdminRequired","hospitalAdminRequired","approvedProfessionalRequired","loginRequired","mobileAuth","requireMobile","partnerRequired","rxPilotRequired","optionalMobile"]
rows=[]
for f in sorted(glob.glob("src/routes/*.ts")):
    s=open(f).read()
    # router-level middleware
    rlev=[a for a in AUTH if re.search(r"router\.use\([^)]*"+a, s)]
    ms=list(re.finditer(r"router\.(get|post|put|patch|delete)\(\s*\n?\s*[\"'`]([^\"'`]+)[\"'`]", s))
    for i,m in enumerate(ms):
        body=s[m.start(): ms[i+1].start() if i+1<len(ms) else len(s)]
        head=body[:300]
        auth=[a for a in AUTH if a in head]+rlev
        own=sorted({lab for k,lab in OWN if k in body})
        params=re.findall(r":(\w+)", m.group(2))
        params+= sorted(set(re.findall(r"(?:req\.body|req\.query|\bd)\??\.(\w*_id|\w*Id)\b", body)))
        rows.append(dict(file=f.split("/")[-1],method=m.group(1).upper(),path=m.group(2),auth=sorted(set(auth)),params=params,own=own))
json.dump(rows,open(sys.argv[1],"w"),ensure_ascii=False,indent=0)
flag=[r for r in rows if r["params"] and not r["own"]]
noauth=[r for r in rows if not r["auth"]]
print(len(rows),"routes;", len(flag),"param-without-ownership-evidence;", len(noauth),"no-auth-middleware")
for r in flag: print("FLAG",r["file"],r["method"],r["path"],r["auth"])
