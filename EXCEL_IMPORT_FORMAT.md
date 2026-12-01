# Auction Excel / CSV Player Import Specification (For Agents & Organizers)

Follow this exact schema when generating `.xlsx`, `.xls`, or `.csv` files for the auction **Import Excel** uploader.

---

## 1. Recommended Sheet Schema

Use a single clean header row (`Row 1`) followed only by player rows:

| Column | Required | Supported Header Aliases | Example Values |
| :--- | :--- | :--- | :--- |
| **Category** | Recommended* | `Category`, `Cat`, `Tier`, `Set`, `Group`, `Pool`, `Division` | `Goalkeeper_White`, `Defender_White`, `Midfielder_White`, `Midfielder_Grey`, `Forward_White` |
| **Player Name** | **Yes** | `Player Name`, `Name`, `Player`, `Full Name`, `Participant`, `Member` | `Md Anjir Hossen`, `Amir Hamza` |
| **Jersey Number** | Optional | `Jersey`, `Jersey No`, `Jersey Number`, `No.`, `No`, `Number`, `Kit`, `Shirt No` | `1`, `07`, `10`, `99` |
| **Position** | Optional | `Position`, `Positions`, `Role`, `Roles`, `Playstyle` | `Goal Keeper`, `Defense`, `Midfield`, `Forward` (or comma-separated like `"Forward,Midfield"`) |
| **Base Price** | Optional | `Price`, `Base`, `Base Price`, `Cost`, `Amount` | `50`, `100` (defaults to category base bid if omitted) |

\* You may also omit the `Category` column if you:
- Put one **worksheet tab per category** inside an `.xlsx` workbook (tab name = category name), OR
- Choose a specific **Target Category** in the UI dropdown, OR
- Use **category-as-column-headers** (`PLATINUM | GOLD | SILVER` with player names beneath each column).

---

## 2. Canonical Position Names by Sport

### Football (`sport = "football"`)
The system enforces quotas using 4 fixed canonical positions:
- `Goal Keeper` (accepted aliases: `Goalkeeper`, `GK`, `Keeper`, `Goalie`)
- `Defense` (accepted aliases: `Defender`, `Defence`, `DEF`, `DF`, `CB`, `LB`, `RB`, `Wingback`)
- `Midfield` (accepted aliases: `Midfielder`, `MID`, `MF`, `CM`, `CAM`, `CDM`, `LM`, `RM`)
- `Forward` (accepted aliases: `FWD`, `FW`, `Striker`, `ST`, `CF`, `LW`, `RW`, `Attacker`)

Multi-position players can list multiple separated by commas: `"Forward,Midfield"`.

### Cricket (`sport = "cricket"`) & Badminton (`sport = "badminton"`)
Free-text labels are preserved as entered (e.g., `Batsman`, `Fast Bowler`, `All-Rounder`, `Wicket Keeper`, or `Singles`, `Doubles`).

---

## 3. Formatting Rules for Agents Generating Files

1. **Keep summary tables out or clearly marked**:
   - Put tournament summaries / team manager rosters in a separate workbook/tab or after an `AUCTION SUMMARY` marker row (the importer stops reading a player table if it sees `AUCTION SUMMARY`, `Position,Players`, or `Team Manager`).
2. **Enable "Create missing categories"** when uploading new category names (like `Goalkeeper_White`, `Midfielder_Grey`) that haven't been added in Player DB yet — category base/step can then be tuned inline on each category card.
3. **Avoid duplicate names within the same category**: duplicates in the same category are skipped cleanly during import.
4. **Max file size**: `2 MB` per import (supports `.xlsx`, `.xls`, and UTF-8 `.csv`).

---

## 4. Ready-to-Use CSV Example (Football Tier + Jersey + Position)

```csv
Category,Player Name,No.,Position
Goalkeeper_White,Md Anjir Hossen,1,Goalkeeper
Goalkeeper_White,Md sharior Akram,2,Goalkeeper
Defender_White,Amir Hamza,4,Defender
Defender_White,Abdullah Al Naowal Dhrubo,5,Defender
Midfielder_White,Sajjad Hossain,6,Midfielder
Midfielder_Grey,Md. Ashiquzzaman Bijoy,8,Midfielder
Midfielder_Black,AB Bishal,10,Midfielder
Forward_White,Foysal Hossain,9,Forward
Forward_Grey,Zihad Hasan,11,Forward
```

---

## 5. Minimal Python (`pandas` / `openpyxl`) Generator Snippet for Agents

```python
import pandas as pd

rows = [
    {"Category": "Goalkeeper_White", "Player Name": "Md Anjir Hossen", "No.": 1, "Position": "Goalkeeper"},
    {"Category": "Defender_White",   "Player Name": "Amir Hamza",      "No.": 4, "Position": "Defender"},
    {"Category": "Midfielder_White", "Player Name": "Sajjad Hossain",  "No.": 6, "Position": "Midfielder"},
    {"Category": "Forward_White",    "Player Name": "Foysal Hossain",  "No.": 9, "Position": "Forward"},
]

pd.DataFrame(rows).to_excel("players_import.xlsx", index=False)
```
