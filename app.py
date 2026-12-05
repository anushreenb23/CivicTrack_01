import os
import re
import sqlite3
import time
import secrets
from datetime import timedelta

from flask import Flask, request, session, jsonify, send_from_directory
from werkzeug.security import generate_password_hash, check_password_hash

ROOT = os.path.dirname(os.path.abspath(__file__))
UPLOAD_DIR = os.path.join(ROOT, "uploads")
DB_PATH = os.path.join(ROOT, "civictrack.sqlite")
os.makedirs(UPLOAD_DIR, exist_ok=True)


# ---- tiny .env reader (no extra package needed) ----
def load_env():
    path = os.path.join(ROOT, ".env")
    if not os.path.exists(path):
        return
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


load_env()

PORT = int(os.environ.get("PORT", 3000))
ADMIN_EMAIL = os.environ.get("MUNICIPALITY_EMAIL", "municipality@civictrack.local").lower()
ADMIN_PASSWORD = os.environ.get("MUNICIPALITY_PASSWORD", "ChangeThisPassword123!")
STATUSES = ["Submitted", "Under Review", "In Progress", "Resolved", "Rejected"]
ALLOWED_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}

app = Flask(__name__, static_folder=os.path.join(ROOT, "public"), static_url_path="")
app.secret_key = os.environ.get("SESSION_SECRET", "development-only-change-this-secret")
app.permanent_session_lifetime = timedelta(hours=8)
app.config["MAX_CONTENT_LENGTH"] = 6 * 1024 * 1024
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"


def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def init_db():
    conn = get_db()
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            email TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'citizen',
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TABLE IF NOT EXISTS reports (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            title TEXT NOT NULL,
            description TEXT NOT NULL,
            category TEXT NOT NULL,
            ai_label TEXT,
            image_path TEXT,
            latitude REAL NOT NULL,
            longitude REAL NOT NULL,
            address TEXT,
            status TEXT NOT NULL DEFAULT 'Submitted',
            created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY(user_id) REFERENCES users(id)
        );
        """
    )
    exists = conn.execute("SELECT id FROM users WHERE email=?", (ADMIN_EMAIL,)).fetchone()
    if not exists:
        conn.execute(
            "INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,'municipality')",
            ("Municipality Administrator", ADMIN_EMAIL, generate_password_hash(ADMIN_PASSWORD)),
        )
        print("Municipality login created from environment settings.")
    conn.commit()
    conn.close()


def safe_user(row):
    return {"id": row["id"], "name": row["name"], "email": row["email"], "role": row["role"]}


def err(message, code=400):
    return jsonify({"error": message}), code


def signed_in():
    return session.get("user")


# ---------------- pages & uploads ----------------
@app.route("/")
def home():
    return send_from_directory(app.static_folder, "index.html")


@app.route("/uploads/<path:filename>")
def uploads(filename):
    return send_from_directory(UPLOAD_DIR, filename)


# ---------------- auth ----------------
@app.get("/api/me")
def me():
    return jsonify({"user": signed_in()})


@app.post("/api/register")
def register():
    data = request.get_json(silent=True) or {}
    name = str(data.get("name", "")).strip()
    email = str(data.get("email", "")).strip().lower()
    password = str(data.get("password", ""))
    if not name or not email or len(password) < 8:
        return err("Enter your name, email and a password with at least 8 characters.")
    conn = get_db()
    try:
        cur = conn.execute(
            "INSERT INTO users(name,email,password_hash,role) VALUES(?,?,?,'citizen')",
            (name, email, generate_password_hash(password)),
        )
        conn.commit()
        row = conn.execute("SELECT id,name,email,role FROM users WHERE id=?", (cur.lastrowid,)).fetchone()
    except sqlite3.IntegrityError:
        return err("This email is already registered.")
    finally:
        conn.close()
    session.permanent = True
    session["user"] = safe_user(row)
    return jsonify({"user": session["user"]})


@app.post("/api/login")
def login():
    data = request.get_json(silent=True) or {}
    email = str(data.get("email", "")).strip().lower()
    password = str(data.get("password", ""))
    conn = get_db()
    row = conn.execute("SELECT * FROM users WHERE email=?", (email,)).fetchone()
    conn.close()
    if not row or not check_password_hash(row["password_hash"], password):
        return err("Email or password is incorrect.", 401)
    session.permanent = True
    session["user"] = safe_user(row)
    return jsonify({"user": session["user"]})


@app.post("/api/logout")
def logout():
    session.clear()
    return jsonify({"ok": True})


# ---------------- reports ----------------
@app.post("/api/reports")
def create_report():
    user = signed_in()
    if not user:
        return err("Please sign in first.", 401)

    f = request.form
    title = f.get("title", "").strip()
    description = f.get("description", "").strip()
    category = f.get("category", "").strip()
    ai_label = f.get("aiLabel", "").strip() or None
    address = f.get("address", "").strip() or None
    try:
        lat = float(f.get("latitude", ""))
        lng = float(f.get("longitude", ""))
    except ValueError:
        lat = lng = None

    if not title or not description or not category or lat is None:
        return err("Complete the title, description, category and location.")

    image_path = None
    photo = request.files.get("photo")
    if photo and photo.filename:
        ext = ALLOWED_TYPES.get(photo.mimetype)
        if not ext:
            return err("Upload JPG, PNG or WEBP images only.")
        filename = f"{int(time.time() * 1000)}-{secrets.token_hex(6)}{ext}"
        photo.save(os.path.join(UPLOAD_DIR, filename))
        image_path = f"/uploads/{filename}"

    conn = get_db()
    cur = conn.execute(
        """INSERT INTO reports(user_id,title,description,category,ai_label,image_path,latitude,longitude,address)
           VALUES(?,?,?,?,?,?,?,?,?)""",
        (user["id"], title, description, category, ai_label, image_path, lat, lng, address),
    )
    conn.commit()
    row = conn.execute(
        "SELECT r.*,u.name AS citizen_name FROM reports r JOIN users u ON u.id=r.user_id WHERE r.id=?",
        (cur.lastrowid,),
    ).fetchone()
    conn.close()
    return jsonify({"report": dict(row)})


@app.get("/api/reports")
def list_reports():
    user = signed_in()
    if not user:
        return err("Please sign in first.", 401)
    conn = get_db()
    if user["role"] == "municipality":
        rows = conn.execute(
            """SELECT r.*,u.name AS citizen_name,u.email AS citizen_email
               FROM reports r JOIN users u ON u.id=r.user_id ORDER BY r.created_at DESC, r.id DESC"""
        ).fetchall()
    else:
        rows = conn.execute(
            """SELECT r.*,u.name AS citizen_name
               FROM reports r JOIN users u ON u.id=r.user_id
               WHERE r.user_id=? ORDER BY r.created_at DESC, r.id DESC""",
            (user["id"],),
        ).fetchall()
    conn.close()
    return jsonify({"reports": [dict(r) for r in rows]})


@app.patch("/api/reports/<int:report_id>/status")
def update_status(report_id):
    user = signed_in()
    if not user or user["role"] != "municipality":
        return err("Municipality access only.", 403)
    data = request.get_json(silent=True) or {}
    status = data.get("status")
    if status not in STATUSES:
        return err("Invalid status.")
    conn = get_db()
    cur = conn.execute(
        "UPDATE reports SET status=?, updated_at=CURRENT_TIMESTAMP WHERE id=?", (status, report_id)
    )
    conn.commit()
    conn.close()
    if cur.rowcount == 0:
        return err("Report not found.", 404)
    return jsonify({"ok": True})


@app.get("/api/municipality/summary")
def summary():
    user = signed_in()
    if not user or user["role"] != "municipality":
        return err("Municipality access only.", 403)
    conn = get_db()
    total = conn.execute("SELECT COUNT(*) n FROM reports").fetchone()["n"]
    open_ = conn.execute(
        "SELECT COUNT(*) n FROM reports WHERE status NOT IN ('Resolved','Rejected')"
    ).fetchone()["n"]
    resolved = conn.execute("SELECT COUNT(*) n FROM reports WHERE status='Resolved'").fetchone()["n"]
    cats = conn.execute(
        "SELECT category, COUNT(*) count FROM reports GROUP BY category ORDER BY count DESC"
    ).fetchall()
    conn.close()
    return jsonify({"total": total, "open": open_, "resolved": resolved, "categories": [dict(c) for c in cats]})


@app.errorhandler(413)
def too_large(_e):
    return err("Photo must be 5 MB or smaller.", 413)


@app.errorhandler(404)
def not_found(_e):
    if request.path.startswith("/api/"):
        return err("Not found.", 404)
    return send_from_directory(app.static_folder, "index.html")


@app.errorhandler(Exception)
def server_error(e):
    print("Error:", e)
    return err("Request failed.", 500)


init_db()

if __name__ == "__main__":
    print(f"CivicTrack running at http://localhost:{PORT}")
    app.run(host="127.0.0.1", port=PORT, debug=False)
